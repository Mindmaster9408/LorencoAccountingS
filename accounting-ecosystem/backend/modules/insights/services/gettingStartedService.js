'use strict';

/**
 * ============================================================================
 * Insights Phase 6 — "Getting started" checklist (sellable: can a new client
 * get going alone?)
 * ============================================================================
 * Seven steps that turn an empty Insights into a useful one. Each is worked out
 * from data that already exists — nothing is stored, nothing is ticked by hand,
 * so the list can never be "done" while the thing itself is missing.
 * Shown to the people who set Insights up (pack builders / budget managers),
 * never to a read-only owner.
 * ============================================================================
 */

const db = require('../../accounting/config/database');
const { fetchFyStartMonth } = require('../../accounting/services/glReportData');
const { _internal: { fyStartFor, fyLabel } } = require('./kpiService');
const { todaySA } = require('../../../shared/utils/expiry');

const BANK_FRESH_DAYS = 45;

function daysBetween(a, b) { return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000); }

/** Pure: the checklist from the facts. */
function buildChecklist(f, today) {
  const bankAge = f.lastBankDate ? daysBetween(f.lastBankDate, today) : null;
  const items = [
    { key: 'ledger', done: f.hasLedger, title: 'Books in Ledger Leo',
      detail: f.hasLedger ? 'Ledger Leo has posted entries — the dashboard fills itself.' : 'Insights reads Ledger Leo. Post the opening balances or the first invoices / bank lines in Leo.',
      action: { kind: 'app', target: '/accounting/dashboard.html', label: 'Open Ledger Leo' } },
    { key: 'bank', done: bankAge != null && bankAge <= BANK_FRESH_DAYS, title: 'Bank up to date',
      detail: bankAge == null ? 'No bank lines are posted in Leo yet — cash and the forecast start from the bank.'
        : bankAge <= BANK_FRESH_DAYS ? `Last bank line posted ${bankAge} day${bankAge === 1 ? '' : 's'} ago.`
        : `The last bank line in Leo is ${bankAge} days old — import and allocate the bank so cash and the forecast are right.`,
      action: { kind: 'app', target: '/accounting/bank.html', label: 'Open the bank in Leo' } },
    { key: 'budget', done: f.hasBudget, title: `Budget for ${f.fyLabel}`,
      detail: f.hasBudget ? 'Budget vs actual shows on the dashboard and in packs.' : 'A budget gives budget vs actual on every card. Start from last year + a percentage.',
      action: { kind: 'view', target: 'budgets', label: 'Budgets' } },
    { key: 'targets', done: f.targetCount > 0, title: 'Key ratio targets',
      detail: f.targetCount > 0 ? `${f.targetCount} target${f.targetCount === 1 ? '' : 's'} set for ${f.fyLabel}.` : 'Targets turn the key ratios green, amber or red.',
      action: { kind: 'view', target: 'targets', label: 'Targets' } },
    { key: 'min_cash', done: f.minCash != null, title: 'Minimum cash for the forecast',
      detail: f.minCash != null ? (f.alertsOn ? 'Set — the Monday low-cash e-mail is on.' : 'Set — switch on the Monday low-cash e-mail if the owner wants it.') : 'With a minimum, the 13-week forecast shows when cash runs too low.',
      action: { kind: 'view', target: 'forecast', label: 'Forecast' } },
    { key: 'owner', done: f.ownerCount > 0, title: 'The owner can log in',
      detail: f.ownerCount > 0 ? `${f.ownerCount} owner login${f.ownerCount === 1 ? '' : 's'} with access.` : 'Invite the owner on the ECO Hub (Users) with the role "Owner (read-only, Insights only)".',
      action: { kind: 'app', target: '/dashboard', label: 'Open the ECO Hub' } },
    { key: 'pack', done: f.publishedPacks > 0, title: 'First report pack published',
      detail: f.publishedPacks > 0 ? `${f.publishedPacks} pack${f.publishedPacks === 1 ? '' : 's'} published.` : 'A monthly pack with your notes freezes the figures and e-mails the owner a link.',
      action: { kind: 'view', target: 'packs', label: 'Report packs' } },
  ];
  return { items, done: items.filter(i => i.done).length, total: items.length, complete: items.every(i => i.done) };
}

async function gettingStarted(companyId, today = todaySA()) {
  const startMonth = await fetchFyStartMonth(companyId);
  const fyStart = fyStartFor(today, startMonth);
  const { rows: [f] } = await db.query(
    `SELECT EXISTS (SELECT 1 FROM journals WHERE company_id = $1 AND status IN ('posted','reversed')) AS has_ledger,
            (SELECT to_char(MAX(j.date), 'YYYY-MM-DD') FROM journals j
               JOIN journal_lines jl ON jl.journal_id = j.id JOIN accounts a ON a.id = jl.account_id
              WHERE j.company_id = $1 AND j.status IN ('posted','reversed') AND a.reporting_group = 'bank_cash' AND j.date <= $3) AS last_bank,
            EXISTS (SELECT 1 FROM insights_budgets b JOIN insights_budget_lines l ON l.budget_id = b.id
                     WHERE b.company_id = $1 AND b.segment_value_id IS NULL AND b.fy_start = $2) AS has_budget,
            (SELECT COUNT(*) FROM insights_kpi_targets WHERE company_id = $1 AND fy_start = $2)::int AS targets,
            (SELECT min_cash FROM insights_forecast_settings WHERE company_id = $1) AS min_cash,
            COALESCE((SELECT alerts_enabled FROM insights_forecast_settings WHERE company_id = $1), FALSE) AS alerts_on,
            (SELECT COUNT(*) FROM user_company_access uca JOIN users u ON u.id = uca.user_id
              WHERE uca.company_id = $1 AND uca.is_active AND u.is_active IS NOT FALSE
                AND uca.role IN ('owner_viewer','business_owner') AND COALESCE(u.is_super_admin, FALSE) = FALSE)::int AS owners,
            (SELECT COUNT(*) FROM insights_report_packs WHERE company_id = $1 AND group_id IS NULL AND status = 'published')::int AS packs`,
    [companyId, fyStart, today]);
  return {
    fyStart, fyLabel: fyLabel(fyStart),
    ...buildChecklist({
      hasLedger: f.has_ledger, lastBankDate: f.last_bank, hasBudget: f.has_budget, targetCount: f.targets,
      minCash: f.min_cash == null ? null : Number(f.min_cash), alertsOn: f.alerts_on, ownerCount: f.owners,
      publishedPacks: f.packs, fyLabel: fyLabel(fyStart),
    }, today),
  };
}

module.exports = { gettingStarted, _internal: { buildChecklist } };
