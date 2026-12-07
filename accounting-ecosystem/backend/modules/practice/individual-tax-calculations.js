/* =============================================================
   Practice Individual Income Tax — Draft Calculation Engine  (Codebox 28)

   DRAFT / REVIEW ONLY. NOT SARS-final.
   NOT eFiling submission. NOT tax advice.
   All output requires accountant review before use.

   Mounted ADDITIONALLY at /api/practice/individual-tax (alongside individual-tax.js).
   Routes in this file cover:
     GET    /:returnId/calculations
     POST   /:returnId/calculations/run-draft
     GET    /calculations/:id/events       ← registered before GET /calculations/:id
     POST   /calculations/:id/submit-review
     POST   /calculations/:id/approve
     POST   /calculations/:id/reject
     GET    /calculations/:id
     PUT    /calculations/:id
   ============================================================= */
'use strict';

const express = require('express');
const router  = express.Router();
const { supabase }        = require('../../config/database');
const { auditFromReq }    = require('../../middleware/audit');
const { getConstants, CONSTANTS_VERSION } = require('./individual-tax-constants');
const { calculateIndividualTax } = require('./individual-tax-engine');

// ─── Constants ────────────────────────────────────────────────────────────────

const CALC_STATUSES = [
    'draft', 'ready_for_review', 'reviewed', 'approved', 'rejected', 'cancelled',
];

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function verifyReturnOwnership(cid, returnId) {
    const { data } = await supabase
        .from('practice_individual_tax_returns')
        .select('*')
        .eq('id', returnId)
        .eq('company_id', cid)
        .single();
    return data || null;
}

async function verifyCalcOwnership(cid, calcId) {
    const { data } = await supabase
        .from('practice_individual_tax_calculations')
        .select('*')
        .eq('id', calcId)
        .eq('company_id', cid)
        .single();
    return data || null;
}

async function logCalcEvent(cid, calcId, returnId, eventType, extras = {}) {
    await supabase.from('practice_individual_tax_calculation_events').insert({
        company_id:     cid,
        calculation_id: calcId,
        tax_return_id:  returnId,
        event_type:     eventType,
        old_status:     extras.old_status    || null,
        new_status:     extras.new_status    || null,
        actor_user_id:  extras.actor_user_id || null,
        notes:          extras.notes         || null,
        metadata:       extras.metadata      || {},
    });
}

// ─── Core Calculation Logic ───────────────────────────────────────────────────

async function runDraftCalculation(cid, taxReturn) {
    const returnId = taxReturn.id;
    const taxYear  = Number(taxReturn.tax_year);

    // No silent fallback to another year's figures (2026-12-07).
    const jsConstants = getConstants(taxYear);
    if (!jsConstants) {
        throw Object.assign(new Error('There are no tax tables for the ' + taxYear + ' year of assessment yet. ' +
            'Supported years: ' + require('./individual-tax-constants').SUPPORTED_TAX_YEARS.join(', ') + '.'), { code: 'TAX_YEAR_UNSUPPORTED' });
    }

    const [incomeRes, dedRes, profRes] = await Promise.all([
        supabase.from('practice_individual_tax_income_entries')
            .select('income_type, gross_amount, tax_withheld')
            .eq('tax_return_id', returnId).eq('company_id', cid),
        supabase.from('practice_individual_tax_deduction_entries')
            .select('deduction_type, amount')
            .eq('tax_return_id', returnId).eq('company_id', cid),
        taxReturn.taxpayer_profile_id
            ? supabase.from('practice_taxpayer_profiles').select('id_number')
                .eq('id', taxReturn.taxpayer_profile_id).eq('company_id', cid).maybeSingle()
            : Promise.resolve({ data: null, error: null }),
    ]);
    for (const r of [incomeRes, dedRes, profRes]) if (r.error) throw r.error;

    // ── Tax tables: the JS year table, overlaid by an ACTIVE DB config when one exists ──
    let constants = jsConstants;
    let source = 'js';
    let tableVersion = jsConstants.version;
    const { data: dbConfigs, error: cfgErr } = await supabase
        .from('practice_tax_year_configs')
        .select('*')
        .eq('tax_year', taxYear)
        .eq('status', 'active')
        .eq('country_code', 'ZA')
        .or('company_id.is.null,company_id.eq.' + cid)
        .order('company_id', { ascending: false, nullsFirst: false })
        .limit(1);
    if (cfgErr) throw cfgErr;
    if (dbConfigs && dbConfigs.length > 0) {
        const cfg = dbConfigs[0];
        const { data: dbBrackets, error: bErr } = await supabase
            .from('practice_tax_brackets').select('*').eq('config_id', cfg.id).order('bracket_order');
        if (bErr) throw bErr;
        const n = (v, d) => (v != null && v !== '' && Number.isFinite(parseFloat(v)) ? parseFloat(v) : d);
        constants = Object.assign({}, jsConstants, {
            version: cfg.config_name || jsConstants.version,
            brackets: (dbBrackets && dbBrackets.length > 0)
                ? dbBrackets.map(b => ({ above: n(b.lower_bound, 0), to: b.upper_bound != null ? n(b.upper_bound, null) : null,
                                          base: n(b.base_tax, 0), rate: n(b.marginal_rate, 0) / 100 }))
                : jsConstants.brackets,
            rebates: {
                primary:   n(cfg.primary_rebate,   jsConstants.rebates.primary),
                secondary: n(cfg.secondary_rebate, jsConstants.rebates.secondary),
                tertiary:  n(cfg.tertiary_rebate,  jsConstants.rebates.tertiary),
            },
            medical_credits_monthly: {
                main_and_first_dependant: n(cfg.medical_credit_main_member,   jsConstants.medical_credits_monthly.main_and_first_dependant),
                additional_dependant:     n(cfg.medical_credit_additional_dep, jsConstants.medical_credits_monthly.additional_dependant),
            },
            retirement: {
                pct: n(cfg.retirement_annuity_pct_limit, jsConstants.retirement.pct * 100) / 100,
                cap: n(cfg.retirement_annuity_annual_cap, jsConstants.retirement.cap),
            },
            donations_pct: n(cfg.donations_pct_limit, jsConstants.donations_pct * 100) / 100,
        });
        source = 'db';
        tableVersion = cfg.config_name || ('DB config ' + cfg.id);
    }

    const inputs = (taxReturn.settings && taxReturn.settings.tax_inputs) || {};
    const result = calculateIndividualTax({
        taxYear, constants,
        income: incomeRes.data || [],
        deductions: dedRes.data || [],
        inputs,
        idNumber: profRes.data ? profRes.data.id_number : null,
    });

    result.tax_table_version = (source === 'db' ? '[DB] ' : '[JS] ') + tableVersion;
    result.assumptions.push('Tax table: ' + (source === 'db' ? 'active DB config "' + tableVersion + '"' : 'built-in SARS figures ' + tableVersion + ' (' + CONSTANTS_VERSION + ')') + '.');
    return result;
}

// ─── Routes ───────────────────────────────────────────────────────────────────
// CRITICAL: /calculations/:id/... (3-segment) and /:returnId/calculations/... (3-segment)
// registered BEFORE the generic /calculations/:id (2-segment) and /:returnId/calculations (2-segment).

// ── GET /calculations/:id/events ──────────────────────────────────────────────

router.get('/calculations/:id/events', async (req, res) => {
    const cid    = req.companyId;
    const calcId = parseInt(req.params.id);

    const calc = await verifyCalcOwnership(cid, calcId);
    if (!calc) return res.status(404).json({ error: 'Calculation not found' });

    const { data, error } = await supabase
        .from('practice_individual_tax_calculation_events')
        .select('*')
        .eq('calculation_id', calcId)
        .eq('company_id', cid)
        .order('created_at', { ascending: false })
        .limit(50);
    if (error) return res.status(500).json({ error: error.message });

    res.json({ events: data || [] });
});

// ── POST /calculations/:id/submit-review ──────────────────────────────────────

router.post('/calculations/:id/submit-review', async (req, res) => {
    const cid    = req.companyId;
    const calcId = parseInt(req.params.id);

    const existing = await verifyCalcOwnership(cid, calcId);
    if (!existing) return res.status(404).json({ error: 'Calculation not found' });
    if (!['draft', 'rejected'].includes(existing.calculation_status))
        return res.status(400).json({ error: 'Only draft or rejected calculations can be submitted for review' });

    try {
        const { data: calc, error } = await supabase
            .from('practice_individual_tax_calculations')
            .update({ calculation_status: 'ready_for_review', updated_at: new Date().toISOString(), updated_by: req.user?.userId || null })
            .eq('id', calcId)
            .eq('company_id', cid)
            .select()
            .single();
        if (error) throw error;

        await logCalcEvent(cid, calcId, existing.tax_return_id, 'individual_tax_calculation_submitted_review', {
            old_status: existing.calculation_status, new_status: 'ready_for_review',
            actor_user_id: req.user?.userId,
        });
        await auditFromReq(req, 'individual_tax_calculation_submitted_review', 'practice_individual_tax_calculations', calcId);

        res.json({ calculation: calc });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── POST /calculations/:id/approve ────────────────────────────────────────────

router.post('/calculations/:id/approve', async (req, res) => {
    const cid    = req.companyId;
    const calcId = parseInt(req.params.id);

    const existing = await verifyCalcOwnership(cid, calcId);
    if (!existing) return res.status(404).json({ error: 'Calculation not found' });
    if (!['ready_for_review', 'reviewed'].includes(existing.calculation_status))
        return res.status(400).json({ error: 'Calculation must be ready_for_review or reviewed to approve' });

    const now = new Date().toISOString();
    try {
        const { data: calc, error } = await supabase
            .from('practice_individual_tax_calculations')
            .update({
                calculation_status: 'approved',
                reviewed_at:        now,
                reviewed_by:        req.user?.userId || null,
                approved_at:        now,
                approved_by:        req.user?.userId || null,
                updated_at:         now,
                updated_by:         req.user?.userId || null,
            })
            .eq('id', calcId)
            .eq('company_id', cid)
            .select()
            .single();
        if (error) throw error;

        await logCalcEvent(cid, calcId, existing.tax_return_id, 'individual_tax_calculation_approved', {
            old_status: existing.calculation_status, new_status: 'approved',
            actor_user_id: req.user?.userId,
            notes: req.body.notes || null,
        });
        await auditFromReq(req, 'individual_tax_calculation_approved', 'practice_individual_tax_calculations', calcId);

        res.json({ calculation: calc });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── POST /calculations/:id/reject ─────────────────────────────────────────────

router.post('/calculations/:id/reject', async (req, res) => {
    const cid    = req.companyId;
    const calcId = parseInt(req.params.id);

    const existing = await verifyCalcOwnership(cid, calcId);
    if (!existing) return res.status(404).json({ error: 'Calculation not found' });
    if (!['ready_for_review', 'reviewed'].includes(existing.calculation_status))
        return res.status(400).json({ error: 'Calculation must be ready_for_review or reviewed to reject' });

    const reason = req.body.rejection_reason || null;
    try {
        const { data: calc, error } = await supabase
            .from('practice_individual_tax_calculations')
            .update({
                calculation_status: 'rejected',
                rejection_reason:   reason,
                updated_at:         new Date().toISOString(),
                updated_by:         req.user?.userId || null,
            })
            .eq('id', calcId)
            .eq('company_id', cid)
            .select()
            .single();
        if (error) throw error;

        await logCalcEvent(cid, calcId, existing.tax_return_id, 'individual_tax_calculation_rejected', {
            old_status: existing.calculation_status, new_status: 'rejected',
            actor_user_id: req.user?.userId,
            notes: reason,
        });
        await auditFromReq(req, 'individual_tax_calculation_rejected', 'practice_individual_tax_calculations', calcId, { metadata: { reason } });

        res.json({ calculation: calc });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── POST /:returnId/calculations/run-draft ────────────────────────────────────

router.post('/:returnId/calculations/run-draft', async (req, res) => {
    const cid      = req.companyId;
    const returnId = parseInt(req.params.returnId);

    const taxReturn = await verifyReturnOwnership(cid, returnId);
    if (!taxReturn) return res.status(404).json({ error: 'Tax return not found' });
    if (taxReturn.status === 'cancelled') return res.status(400).json({ error: 'Cannot calculate on a cancelled return' });

    try {
        const result = await runDraftCalculation(cid, taxReturn);

        // Determine next calculation version
        const { data: existing } = await supabase
            .from('practice_individual_tax_calculations')
            .select('calculation_version')
            .eq('tax_return_id', returnId)
            .eq('company_id', cid)
            .order('calculation_version', { ascending: false })
            .limit(1);

        const nextVersion = existing && existing.length > 0
            ? (existing[0].calculation_version + 1)
            : 1;

        const calcName = 'Draft Calculation v' + nextVersion + ' — ' + taxReturn.tax_year;

        const { data: calc, error } = await supabase
            .from('practice_individual_tax_calculations')
            .insert({
                company_id:                 cid,
                tax_return_id:              returnId,
                client_id:                  taxReturn.client_id,
                taxpayer_profile_id:        taxReturn.taxpayer_profile_id,
                tax_year:                   taxReturn.tax_year,
                calculation_name:           calcName,
                calculation_status:         'draft',
                calculation_version:        nextVersion,

                gross_income_total:         result.gross_income_total,
                taxable_income_total:       result.taxable_income_total,
                deduction_total:            result.deduction_total,
                taxable_after_deductions:   result.taxable_after_deductions,
                normal_tax_before_rebates:  result.normal_tax_before_rebates,
                primary_rebate:             result.primary_rebate,
                secondary_rebate:           result.secondary_rebate,
                tertiary_rebate:            result.tertiary_rebate,
                medical_tax_credit:         result.medical_tax_credit,
                additional_medical_credit:  result.additional_medical_credit,
                tax_after_rebates:          result.tax_after_rebates,
                paye_withheld:              result.paye_withheld,
                provisional_tax_paid:       result.provisional_tax_paid,
                estimated_tax_payable:      result.estimated_tax_payable,
                estimated_refund:           result.estimated_refund,

                tax_table_version:          result.tax_table_version,
                warning_flags:              result.warning_flags,
                calculation_lines:          result.calculation_lines,
                assumptions:                result.assumptions,

                created_by:                 req.user?.userId || null,
                updated_by:                 req.user?.userId || null,
            })
            .select()
            .single();
        if (error) throw error;

        await logCalcEvent(cid, calc.id, returnId, 'individual_tax_calculation_run', {
            actor_user_id: req.user?.userId,
            metadata: {
                calculation_version: nextVersion,
                gross_income_total:  result.gross_income_total,
                warning_count:       result.warning_flags.length,
            },
        });
        await auditFromReq(req, 'individual_tax_calculation_run', 'practice_individual_tax_calculations', calc.id, {
            metadata: { tax_return_id: returnId, version: nextVersion },
        });

        res.status(201).json({ calculation: calc });
    } catch (err) {
        if (err && err.code === 'TAX_YEAR_UNSUPPORTED') return res.status(422).json({ error: err.message, code: err.code });
        res.status(500).json({ error: err.message });
    }
});

// ── GET /calculations/:id ─────────────────────────────────────────────────────

router.get('/calculations/:id', async (req, res) => {
    const cid    = req.companyId;
    const calcId = parseInt(req.params.id);

    const calc = await verifyCalcOwnership(cid, calcId);
    if (!calc) return res.status(404).json({ error: 'Calculation not found' });

    res.json({ calculation: calc });
});

// ── PUT /calculations/:id ─────────────────────────────────────────────────────

router.put('/calculations/:id', async (req, res) => {
    const cid    = req.companyId;
    const calcId = parseInt(req.params.id);

    const existing = await verifyCalcOwnership(cid, calcId);
    if (!existing) return res.status(404).json({ error: 'Calculation not found' });
    if (existing.calculation_status === 'cancelled')
        return res.status(400).json({ error: 'Cannot modify a cancelled calculation' });

    const allowed = ['calculation_name', 'provisional_tax_paid', 'notes', 'internal_notes'];
    const updates = { updated_at: new Date().toISOString(), updated_by: req.user?.userId || null };
    allowed.forEach(k => { if (req.body[k] !== undefined) updates[k] = req.body[k]; });

    if (updates.provisional_tax_paid != null)
        updates.provisional_tax_paid = parseFloat(updates.provisional_tax_paid);

    try {
        const { data: calc, error } = await supabase
            .from('practice_individual_tax_calculations')
            .update(updates)
            .eq('id', calcId)
            .eq('company_id', cid)
            .select()
            .single();
        if (error) throw error;

        await logCalcEvent(cid, calcId, existing.tax_return_id, 'individual_tax_calculation_updated', {
            actor_user_id: req.user?.userId,
        });

        res.json({ calculation: calc });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── GET /:returnId/calculations ───────────────────────────────────────────────

router.get('/:returnId/calculations', async (req, res) => {
    const cid      = req.companyId;
    const returnId = parseInt(req.params.returnId);

    const taxReturn = await verifyReturnOwnership(cid, returnId);
    if (!taxReturn) return res.status(404).json({ error: 'Tax return not found' });

    const { data, error } = await supabase
        .from('practice_individual_tax_calculations')
        .select('*')
        .eq('tax_return_id', returnId)
        .eq('company_id', cid)
        .neq('calculation_status', 'cancelled')
        .order('calculation_version', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });

    res.json({ calculations: data || [] });
});

// ─── Export ───────────────────────────────────────────────────────────────────

module.exports = router;
