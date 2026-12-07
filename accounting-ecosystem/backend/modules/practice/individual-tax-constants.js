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

// Travel allowance cost scale (s8(1)(b), "Rate per Kilometre Schedule").
// Band: vehicle value (incl. VAT) up to `up_to` (null = above the last band);
// fixed = R per year, fuel / maint = cents per km — exactly as SARS prints them.
// 2023–2025 sourced 2026-12-07 from the Government Gazette notices "Fixing of
// rate per kilometre in respect of motor vehicles" (s8(1)(b)(ii) and (iii)):
//   2023: GN 1848, GG 46015 (8 March 2022)  — years commencing on/after 1 March 2022
//   2024: Notice 3112, GG 48162 (3 March 2023) — on/after 1 March 2023
//   2025: Notice 4456, GG 50243 (1 March 2024) — on/after 1 March 2024
//         (matches PAYE-GEN-01-G03-A01 rev 17; the SARS 2024-25 eLogbook prints
//         464c for the simplified rate, but the Gazette and schedule say 484c)
const TRAVEL_COST_SCALE_2023 = [   // GN 1848, GG 46015 — R95 000 bands, 8 bands only
    { up_to: 95000,  fixed: 29836,  fuel: 131.7, maint: 40.9 },
    { up_to: 190000, fixed: 52889,  fuel: 147.0, maint: 51.1 },
    { up_to: 285000, fixed: 76033,  fuel: 159.7, maint: 56.3 },
    { up_to: 380000, fixed: 96197,  fuel: 171.8, maint: 61.5 },
    { up_to: 475000, fixed: 116438, fuel: 183.8, maint: 72.3 },
    { up_to: 570000, fixed: 137735, fuel: 210.8, maint: 84.9 },
    { up_to: 665000, fixed: 159031, fuel: 218.0, maint: 105.5 },
    { up_to: null,   fixed: 159031, fuel: 218.0, maint: 105.5 },
];
const TRAVEL_COST_SCALE_2024 = [   // Notice 3112, GG 48162
    { up_to: 100000, fixed: 33760,  fuel: 141.5, maint: 43.8 },
    { up_to: 200000, fixed: 60329,  fuel: 158.0, maint: 54.8 },
    { up_to: 300000, fixed: 86958,  fuel: 171.7, maint: 60.4 },
    { up_to: 400000, fixed: 110554, fuel: 184.6, maint: 65.9 },
    { up_to: 500000, fixed: 134150, fuel: 197.6, maint: 77.5 },
    { up_to: 600000, fixed: 158856, fuel: 226.6, maint: 91.0 },
    { up_to: 700000, fixed: 183611, fuel: 230.5, maint: 102.1 },
    { up_to: 800000, fixed: 209685, fuel: 234.3, maint: 113.1 },
    { up_to: null,   fixed: 209685, fuel: 234.3, maint: 113.1 },
];
const TRAVEL_COST_SCALE_2025 = [   // Notice 4456, GG 50243
    { up_to: 100000, fixed: 34480,  fuel: 151.7, maint: 46.0 },
    { up_to: 200000, fixed: 61770,  fuel: 169.4, maint: 57.6 },
    { up_to: 300000, fixed: 89119,  fuel: 184.0, maint: 63.5 },
    { up_to: 400000, fixed: 113436, fuel: 197.9, maint: 69.3 },
    { up_to: 500000, fixed: 137752, fuel: 211.8, maint: 81.5 },
    { up_to: 600000, fixed: 163178, fuel: 243.0, maint: 95.6 },
    { up_to: 700000, fixed: 188653, fuel: 247.1, maint: 107.3 },
    { up_to: 800000, fixed: 215447, fuel: 251.2, maint: 118.9 },
    { up_to: null,   fixed: 215447, fuel: 251.2, maint: 118.9 },
];
const TRAVEL_COST_SCALE_2026 = [   // PAYE-GEN-01-G03-A01, effective 1 March 2025
    { up_to: 100000, fixed: 33940,  fuel: 146.7, maint: 47.4 },
    { up_to: 200000, fixed: 60688,  fuel: 163.8, maint: 59.3 },
    { up_to: 300000, fixed: 87497,  fuel: 177.9, maint: 65.4 },
    { up_to: 400000, fixed: 111273, fuel: 191.4, maint: 71.4 },
    { up_to: 500000, fixed: 135048, fuel: 204.8, maint: 83.9 },
    { up_to: 600000, fixed: 159934, fuel: 234.9, maint: 98.5 },
    { up_to: 700000, fixed: 184867, fuel: 238.9, maint: 110.5 },
    { up_to: 800000, fixed: 211121, fuel: 242.9, maint: 122.5 },
    { up_to: null,   fixed: 211121, fuel: 242.9, maint: 122.5 },
];
const TRAVEL_COST_SCALE_2027 = [   // PAYE-GEN-01-G03-A01 rev 19, effective 1 March 2026
    { up_to: 115000, fixed: 38344,  fuel: 132.9, maint: 49.1 },
    { up_to: 230000, fixed: 68487,  fuel: 148.4, maint: 61.4 },
    { up_to: 345000, fixed: 98689,  fuel: 161.2, maint: 67.8 },
    { up_to: 460000, fixed: 125393, fuel: 173.4, maint: 74.0 },
    { up_to: 575000, fixed: 152097, fuel: 185.5, maint: 86.9 },
    { up_to: 690000, fixed: 180078, fuel: 212.8, maint: 102.0 },
    { up_to: 805000, fixed: 208106, fuel: 216.5, maint: 114.5 },
    { up_to: 920000, fixed: 237679, fuel: 220.1, maint: 126.1 },
    { up_to: null,   fixed: 237679, fuel: 220.1, maint: 126.9 },   // as printed by SARS
];

const TAX_YEAR_CONSTANTS = {

    // ── 2023 (1 March 2022 – 28 February 2023) ──────────────────────────────
    2023: year('2023-v3', {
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
        travel_cost_scale: TRAVEL_COST_SCALE_2023,
        travel_simplified_rate_c: 418,   // GN 1848 GG 46015, on/after 1 March 2022
    }),

    // ── 2024 (1 March 2023 – 29 February 2024) ──────────────────────────────
    2024: year('2024-v3', {
        brackets: BRACKETS_2024_TO_2026,
        rebates: { primary: 17235, secondary: 9444, tertiary: 3145 },
        medical_credits_monthly: { main_and_first_dependant: 364, additional_dependant: 246 },
        thresholds: { below_65: 95750, age_65_74: 148217, age_75_plus: 165689 },
        travel_cost_scale: TRAVEL_COST_SCALE_2024,
        travel_simplified_rate_c: 464,   // Notice 3112 GG 48162, on/after 1 March 2023
    }),

    // ── 2025 (1 March 2024 – 28 February 2025) — SARS: no changes ───────────
    2025: year('2025-v3', {
        brackets: BRACKETS_2024_TO_2026,
        rebates: { primary: 17235, secondary: 9444, tertiary: 3145 },
        medical_credits_monthly: { main_and_first_dependant: 364, additional_dependant: 246 },
        thresholds: { below_65: 95750, age_65_74: 148217, age_75_plus: 165689 },
        travel_cost_scale: TRAVEL_COST_SCALE_2025,
        travel_simplified_rate_c: 484,   // Notice 4456 GG 50243, on/after 1 March 2024
    }),

    // ── 2026 (1 March 2025 – 28 February 2026) — SARS: no changes ───────────
    2026: year('2026-v2', {
        brackets: BRACKETS_2024_TO_2026,
        rebates: { primary: 17235, secondary: 9444, tertiary: 3145 },
        medical_credits_monthly: { main_and_first_dependant: 364, additional_dependant: 246 },
        thresholds: { below_65: 95750, age_65_74: 148217, age_75_plus: 165689 },
        travel_cost_scale: TRAVEL_COST_SCALE_2026,
        travel_simplified_rate_c: 476,   // Schedule §1.4, effective 1 March 2025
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
        travel_cost_scale: TRAVEL_COST_SCALE_2027,
        travel_simplified_rate_c: 495,   // Schedule §1.4 rev 19, effective 1 March 2026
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
