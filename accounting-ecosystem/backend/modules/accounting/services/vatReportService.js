const db = require('../config/database');
const { derivePeriodForDate } = require('./vatPeriodUtils');
const { getBadge } = require('./reportTruthBadge');
const { getVatAccountIds } = require('./accountRoles');
const { settlementSql } = require('./vatSettlement');

const PERIOD_KEY_CANONICAL = /^\d{4}-\d{2}$/;
const PERIOD_KEY_LEGACY = /^\d{4}\.\d{2}$/;

/**
 * Which posted journals belong to a VAT period ($2 = from, $3 = to, $4 = period id).
 *
 *   - dated inside the period, UNLESS the journal was swept out to a different
 *     period (posted after this period was locked → journalService routes it to
 *     the open period with is_out_of_period = true, keeping its original date)
 *   - OR swept INTO this period from a locked earlier one
 *
 * Before 2026-11-25 the date test had no exclusion, so a late entry counted in
 * BOTH its old (locked/filed) period and the open period it was moved to. No
 * period was locked yet, so no figure had been affected; it mattered from the
 * moment filing a return locks the period (vatReturnsService).
 * Shared with vatDetailReportService so the detail always ties to these totals.
 */
const PERIOD_JOURNAL_FILTER = `(
           (j.date >= $2 AND j.date <= $3
              AND NOT (COALESCE(j.is_out_of_period, false) = true AND j.vat_period_id IS DISTINCT FROM $4))
           OR (j.vat_period_id = $4 AND j.is_out_of_period = true)
         )`;

function round2(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function endOfMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
}

function normalizeVatPeriodKey(input) {
  const raw = String(input || '').trim();

  if (PERIOD_KEY_CANONICAL.test(raw)) {
    return {
      periodKey: raw,
      normalized: false,
      legacyInput: null,
      warning: null,
    };
  }

  if (PERIOD_KEY_LEGACY.test(raw)) {
    const periodKey = raw.replace('.', '-');
    return {
      periodKey,
      normalized: true,
      legacyInput: raw,
      warning: `Legacy VAT period key '${raw}' normalized to '${periodKey}'.`,
    };
  }

  throw new Error('periodKey must be YYYY-MM (legacy YYYY.MM is accepted and normalized)');
}

class VATReportService {
  normalizeVatPeriodKey(input) {
    return normalizeVatPeriodKey(input);
  }

  /** { fromDate, toDate, frequency } for a period-end key under the company's cycle, or null. */
  async _cycleRangeForKey(companyId, key) {
    const { rows } = await db.query('SELECT vat_period, vat_cycle_type FROM companies WHERE id = $1', [companyId]);
    const freq = rows[0] && String(rows[0].vat_period || '').toLowerCase();
    if (!freq || freq === 'monthly') return null;
    try {
      const p = derivePeriodForDate(`${key}-01`, freq, rows[0].vat_cycle_type || 'even');
      return p.periodKey === key ? { fromDate: p.fromDate, toDate: p.toDate, frequency: freq } : null;
    } catch (_) {
      return null;            // unknown frequency → month fallback
    }
  }

  async getVatPeriodRange(companyId, periodKeyInput) {
    const normalized = normalizeVatPeriodKey(periodKeyInput);
    const warnings = [];
    if (normalized.warning) warnings.push(normalized.warning);

    const canonicalKey = normalized.periodKey;
    const legacyKey = canonicalKey.replace('-', '.');

    const periodResult = await db.query(
      `SELECT id, period_key, from_date::text AS from_date, to_date::text AS to_date, status
       FROM vat_periods
       WHERE company_id = $1 AND period_key IN ($2, $3)
       ORDER BY CASE WHEN period_key = $2 THEN 0 ELSE 1 END
       LIMIT 1`,
      [companyId, canonicalKey, legacyKey]
    );

    let periodId = null;
    let dateFrom;
    let dateTo;
    let status = 'draft';

    if (periodResult.rows.length > 0) {
      const row = periodResult.rows[0];
      periodId = row.id;
      dateFrom = row.from_date;
      dateTo = row.to_date;
      status = (row.status || 'draft').toLowerCase();
      if (row.period_key !== canonicalKey) {
        warnings.push(
          `Stored VAT period key '${row.period_key}' is legacy format. Report generated using canonical key '${canonicalKey}'.`
        );
      }
    } else {
      // No row yet: follow the company's VAT cycle (bi-monthly etc.) when one
      // is set and this key is one of its period ends; otherwise the month.
      const cycleRange = await this._cycleRangeForKey(companyId, canonicalKey);
      if (cycleRange) {
        dateFrom = cycleRange.fromDate;
        dateTo = cycleRange.toDate;
        warnings.push(`VAT period row not found. Using the company's ${cycleRange.frequency} VAT cycle dates.`);
      } else {
        const [yearStr, monthStr] = canonicalKey.split('-');
        const year = parseInt(yearStr, 10);
        const month = parseInt(monthStr, 10);
        dateFrom = `${yearStr}-${monthStr}-01`;
        dateTo = endOfMonth(year, month);
        warnings.push('VAT period row not found. Using month boundary date range from normalized period key.');
      }
    }

    return {
      periodId,
      periodKey: canonicalKey,
      dateFrom,
      dateTo,
      status,
      warnings,
    };
  }

  /**
   * The company's VAT input / output accounts — its account roles (audit R9,
   * 2026-11-30), not the fixed codes 1400 / 2300. A missing role is a loud
   * warning on the report instead of a silently empty VAT201.
   */
  async getVatControlAccounts(companyId) {
    const { roles } = await getVatAccountIds(companyId);
    const pick = (r) => (r ? { id: r.id, code: r.code, name: r.name } : null);
    const warnings = [];
    if (!roles.vat_input) {
      warnings.push('VAT Input account is not set (no account role and no asset account 1400) — input VAT shows as 0. Choose it under Chart of Accounts → Account roles.');
    }
    if (!roles.vat_output) {
      warnings.push('VAT Output account is not set (no account role and no liability account 2300) — output VAT shows as 0. Choose it under Chart of Accounts → Account roles.');
    }
    return { inputVatAccount: pick(roles.vat_input), outputVatAccount: pick(roles.vat_output), warnings };
  }

  /** [inputId, outputId] for SQL params; -1 matches no account when a role is missing. */
  async _vatIdParams(companyId) {
    const { inputId, outputId } = await getVatAccountIds(companyId);
    return [inputId || -1, outputId || -1];
  }

  // periodId (optional) additionally pulls in journals that were swept
  // forward into this period from a locked prior period (is_out_of_period=
  // true, vat_period_id=periodId) — their original j.date stays in the past,
  // so a pure date-range filter would silently drop them from the headline
  // VAT201 totals even though they were deliberately assigned to this period.
  async calculateInputVat(companyId, dateFrom, dateTo, periodId = null) {
    const [inputId, outputId] = await this._vatIdParams(companyId);
    const result = await db.query(
      `SELECT COALESCE(SUM(jl.debit - jl.credit), 0) AS input_vat
       FROM journal_lines jl
       INNER JOIN journals j ON j.id = jl.journal_id
       INNER JOIN accounts a ON a.id = jl.account_id
       WHERE j.company_id = $1
         AND j.status IN ('posted', 'reversed')
         AND jl.account_id = $5
         AND ${PERIOD_JOURNAL_FILTER}
         AND NOT ${settlementSql('$6', '$7')}`,
      [companyId, dateFrom, dateTo, periodId, inputId, inputId, outputId]
    );

    return round2(result.rows[0]?.input_vat || 0);
  }

  // Payments to / refunds from SARS (vatSettlement.js) are left out of both
  // totals — paying the VAT clears the liability, it is not a supply.
  async calculateOutputVat(companyId, dateFrom, dateTo, periodId = null) {
    const [inputId, outputId] = await this._vatIdParams(companyId);
    const result = await db.query(
      `SELECT COALESCE(SUM(jl.credit - jl.debit), 0) AS output_vat
       FROM journal_lines jl
       INNER JOIN journals j ON j.id = jl.journal_id
       INNER JOIN accounts a ON a.id = jl.account_id
       WHERE j.company_id = $1
         AND j.status IN ('posted', 'reversed')
         AND jl.account_id = $5
         AND ${PERIOD_JOURNAL_FILTER}
         AND NOT ${settlementSql('$6', '$7')}`,
      [companyId, dateFrom, dateTo, periodId, outputId, inputId, outputId]
    );

    return round2(result.rows[0]?.output_vat || 0);
  }

  /**
   * VAT payments to SARS / refunds from SARS in the period (vatSettlement.js).
   * Left out of the return; returned so the page can show them and the control
   * account tie-out still agrees. outputVat = what they took off the VAT Output
   * account (debit − credit); inputVat = what they took off VAT Input (credit − debit).
   */
  async calculateSettlements(companyId, dateFrom, dateTo, periodId = null) {
    const [inputId, outputId] = await this._vatIdParams(companyId);
    const { rows } = await db.query(
      `SELECT j.id, j.date::text AS date, j.reference, j.description,
              ROUND(COALESCE(SUM(CASE WHEN jl.account_id = $6 THEN jl.debit - jl.credit ELSE 0 END), 0), 2)::float AS output_vat,
              ROUND(COALESCE(SUM(CASE WHEN jl.account_id = $5 THEN jl.credit - jl.debit ELSE 0 END), 0), 2)::float AS input_vat
         FROM journals j
         JOIN journal_lines jl ON jl.journal_id = j.id
        WHERE j.company_id = $1
          AND j.status IN ('posted', 'reversed')
          AND ${PERIOD_JOURNAL_FILTER}
          AND ${settlementSql('$5', '$6')}
        GROUP BY j.id
        ORDER BY j.date, j.id`,
      [companyId, dateFrom, dateTo, periodId, inputId, outputId]
    );
    return {
      count: rows.length,
      outputVat: round2(rows.reduce((t, r) => t + (Number(r.output_vat) || 0), 0)),
      inputVat: round2(rows.reduce((t, r) => t + (Number(r.input_vat) || 0), 0)),
      items: rows.map(r => ({
        journalId: r.id, date: r.date, reference: r.reference || '', description: r.description || '',
        outputVat: Number(r.output_vat) || 0, inputVat: Number(r.input_vat) || 0,
      })),
    };
  }

  async calculateOutOfPeriodVat(companyId, periodId) {
    if (!periodId) {
      return {
        journalCount: 0,
        inputVat: 0,
        outputVat: 0,
        netVat: 0,
      };
    }

    const [inputId, outputId] = await this._vatIdParams(companyId);
    const result = await db.query(
      `SELECT
          COUNT(DISTINCT j.id)::int AS journal_count,
          COALESCE(SUM(CASE WHEN jl.account_id = $3 THEN (jl.debit - jl.credit) ELSE 0 END), 0) AS input_vat,
          COALESCE(SUM(CASE WHEN jl.account_id = $4 THEN (jl.credit - jl.debit) ELSE 0 END), 0) AS output_vat
       FROM journals j
       INNER JOIN journal_lines jl ON jl.journal_id = j.id
       INNER JOIN accounts a ON a.id = jl.account_id
       WHERE j.company_id = $1
         AND j.status IN ('posted', 'reversed')
         AND j.vat_period_id = $2
         AND j.is_out_of_period = true
         AND jl.account_id IN ($3, $4)
         AND NOT ${settlementSql('$3', '$4')}`,
      [companyId, periodId, inputId, outputId]
    );

    const inputVat = round2(result.rows[0]?.input_vat || 0);
    const outputVat = round2(result.rows[0]?.output_vat || 0);

    return {
      journalCount: parseInt(result.rows[0]?.journal_count || 0, 10),
      inputVat,
      outputVat,
      netVat: round2(outputVat - inputVat),
    };
  }

  buildVat201Summary(outputVat, inputVat) {
    return {
      outputVat: round2(outputVat),
      inputVat: round2(inputVat),
      netVatPayableRefundable: round2(outputVat - inputVat),
    };
  }

  async buildSourceBreakdown(companyId, dateFrom, dateTo, periodId) {
    const [inputId, outputId] = await this._vatIdParams(companyId);
    const rows = await db.query(
      `SELECT
          j.id AS journal_id,
          j.source_type,
          j.is_out_of_period,
          COALESCE(SUM(CASE WHEN jl.account_id = $4 THEN (jl.debit - jl.credit) ELSE 0 END), 0) AS input_vat,
          COALESCE(SUM(CASE WHEN jl.account_id = $5 THEN (jl.credit - jl.debit) ELSE 0 END), 0) AS output_vat
       FROM journals j
       INNER JOIN journal_lines jl ON jl.journal_id = j.id
       INNER JOIN accounts a ON a.id = jl.account_id
       WHERE j.company_id = $1
         AND j.status IN ('posted', 'reversed')
         AND j.date >= $2
         AND j.date <= $3
         AND jl.account_id IN ($4, $5)
         AND NOT ${settlementSql('$4', '$5')}
       GROUP BY j.id, j.source_type, j.is_out_of_period`,
      [companyId, dateFrom, dateTo, inputId, outputId]
    );

    const blankBucket = () => ({ journalCount: 0, inputVat: 0, outputVat: 0, netVat: 0 });
    const sourceBreakdown = {
      customerInvoices: blankBucket(),
      supplierInvoices: blankBucket(),
      bankAllocations: blankBucket(),
      manualJournals: blankBucket(),
      outOfPeriod: blankBucket(),
    };

    const unclassifiedSources = {};

    const addToBucket = (bucket, input, output) => {
      sourceBreakdown[bucket].journalCount += 1;
      sourceBreakdown[bucket].inputVat = round2(sourceBreakdown[bucket].inputVat + input);
      sourceBreakdown[bucket].outputVat = round2(sourceBreakdown[bucket].outputVat + output);
      sourceBreakdown[bucket].netVat = round2(sourceBreakdown[bucket].outputVat - sourceBreakdown[bucket].inputVat);
    };

    for (const row of rows.rows) {
      const inputVat = round2(row.input_vat || 0);
      const outputVat = round2(row.output_vat || 0);
      const sourceType = (row.source_type || '').toLowerCase();

      if (row.is_out_of_period) {
        addToBucket('outOfPeriod', inputVat, outputVat);
        continue;
      }

      // Credit notes belong with their invoices (2026-12-01): customer credit notes
      // were reported as 'unclassified'; supplier credit notes are new (migration 203).
      if (sourceType === 'customer_invoice' || sourceType === 'customer_credit_note') {
        addToBucket('customerInvoices', inputVat, outputVat);
      } else if (sourceType === 'supplier_invoice' || sourceType === 'supplier_credit_note') {
        addToBucket('supplierInvoices', inputVat, outputVat);
      } else if (sourceType === 'bank') {
        addToBucket('bankAllocations', inputVat, outputVat);
      } else if (!sourceType || sourceType === 'manual') {
        addToBucket('manualJournals', inputVat, outputVat);
      } else {
        const key = row.source_type || '(blank)';
        if (!unclassifiedSources[key]) {
          unclassifiedSources[key] = { count: 0, inputVat: 0, outputVat: 0 };
        }
        unclassifiedSources[key].count += 1;
        unclassifiedSources[key].inputVat  = round2(unclassifiedSources[key].inputVat  + inputVat);
        unclassifiedSources[key].outputVat = round2(unclassifiedSources[key].outputVat + outputVat);
      }
    }

    if (periodId) {
      const oopByPeriod = await this.calculateOutOfPeriodVat(companyId, periodId);
      sourceBreakdown.outOfPeriod = oopByPeriod;
    }

    const totalUnclassified = Object.values(unclassifiedSources).reduce((s, b) => s + b.count, 0);
    const warnings = [];
    if (totalUnclassified > 0) {
      const typeList = Object.entries(unclassifiedSources)
        .map(([src, b]) => `'${src}' (${b.count} journal${b.count !== 1 ? 's' : ''}, ` +
          `output VAT R ${b.outputVat.toFixed(2)}, input VAT R ${b.inputVat.toFixed(2)})`)
        .join('; ');
      warnings.push(
        `${totalUnclassified} journal${totalUnclassified !== 1 ? 's' : ''} with unrecognised source type` +
        `${Object.keys(unclassifiedSources).length !== 1 ? 's' : ''} could not be classified: ${typeList}. ` +
        `These are included in the VAT totals but not in any source breakdown category. ` +
        `Check the source_type field on these journals.`
      );
    }

    return {
      sourceBreakdown,
      warnings,
      unclassifiedSources: totalUnclassified > 0 ? unclassifiedSources : null,
    };
  }

  async generateVatReport(companyId, periodKey, options = {}) {
    const warnings = [];

    const periodRange = await this.getVatPeriodRange(companyId, periodKey);
    warnings.push(...periodRange.warnings);

    const controls = await this.getVatControlAccounts(companyId);
    warnings.push(...controls.warnings);

    const outputVat = await this.calculateOutputVat(companyId, periodRange.dateFrom, periodRange.dateTo, periodRange.periodId);
    const inputVat = await this.calculateInputVat(companyId, periodRange.dateFrom, periodRange.dateTo, periodRange.periodId);

    const summary = this.buildVat201Summary(outputVat, inputVat);
    const settlements = await this.calculateSettlements(companyId, periodRange.dateFrom, periodRange.dateTo, periodRange.periodId);

    let sourceBreakdown = {
      customerInvoices: { journalCount: 0, inputVat: 0, outputVat: 0, netVat: 0 },
      supplierInvoices: { journalCount: 0, inputVat: 0, outputVat: 0, netVat: 0 },
      bankAllocations: { journalCount: 0, inputVat: 0, outputVat: 0, netVat: 0 },
      manualJournals: { journalCount: 0, inputVat: 0, outputVat: 0, netVat: 0 },
      outOfPeriod: { journalCount: 0, inputVat: 0, outputVat: 0, netVat: 0 },
    };

    const includeSources = options.includeSources !== false;
    if (includeSources) {
      const sourceData = await this.buildSourceBreakdown(
        companyId,
        periodRange.dateFrom,
        periodRange.dateTo,
        periodRange.periodId
      );
      sourceBreakdown = sourceData.sourceBreakdown;
      warnings.push(...sourceData.warnings);
    }

    return {
      companyId,
      periodKey: periodRange.periodKey,
      dateFrom: periodRange.dateFrom,
      dateTo: periodRange.dateTo,
      basis: 'invoice',
      status: periodRange.status,
      outputVat: summary.outputVat,
      inputVat: summary.inputVat,
      netVatPayableRefundable: summary.netVatPayableRefundable,
      settlements,               // payments to / refunds from SARS — not in the return
      warnings,
      sourceBreakdown,
      generatedAt: new Date().toISOString(),
      generatedBy: options.generatedBy || null,
      calculationVersion: 'VAT_ENGINE_V1', // TODO: hook this into immutable VAT snapshot persistence during period lock/submission.
      reportTruth: getBadge('posted_gl_only'),
    };
  }
}

module.exports = new VATReportService();
module.exports.normalizeVatPeriodKey = normalizeVatPeriodKey;
module.exports.PERIOD_JOURNAL_FILTER = PERIOD_JOURNAL_FILTER;
