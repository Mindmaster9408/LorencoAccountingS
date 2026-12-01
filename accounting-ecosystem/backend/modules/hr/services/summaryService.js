/**
 * ============================================================================
 * HR — roles + attention summary (shared by the HR API and Insights)
 * ============================================================================
 * One definition of who may see HR / disciplinary data and of the attention
 * list, so the HR app and the Insights dashboard can never disagree.
 * Read-only.
 * ============================================================================
 */
const { supabase } = require('../../../config/database');
const { buildAttentionList } = require('./expiryService');
const { todaySA } = require('../../../shared/utils/expiry');
// Supabase returns at most 1000 rows per request (even with .range) — read every page.
// Helper lives in Paytime's services (read-only import, file untouched).
const { fetchAllRows } = require('../../payroll/services/fetchAllRows');

const HR_ROLES = new Set(['super_admin', 'business_owner', 'practice_manager', 'administrator', 'admin', 'accountant', 'payroll_admin']);
const DISCIPLINARY_ROLES = new Set(['super_admin', 'business_owner', 'practice_manager', 'administrator', 'admin']);

function canSeeHr(user) { return !!user?.isSuperAdmin || HR_ROLES.has(user?.role); }
function canSeeDisciplinary(user) { return !!user?.isSuperAdmin || DISCIPLINARY_ROLES.has(user?.role); }

function fullName(e) {
  return [e.first_name, e.last_name].filter(Boolean).join(' ').trim() || e.employee_code || `Employee ${e.id}`;
}

/**
 * @returns {{ today, windowDays, headcount, counts: {expired, due, upcoming}, items }}
 */
async function buildHrAttention(companyId, { includeDisciplinary, windowDays = 60, today = todaySA() } = {}) {
  const all = q => fetchAllRows(q);
  const [emps, docs, training, contracts, profiles, disc] = await Promise.all([
    all(() => supabase.from('employees').select('id, first_name, last_name, employee_code, is_active').eq('company_id', companyId)),
    all(() => supabase.from('hr_documents').select('id, employee_id, title, expiry_date, status, category')
      .eq('company_id', companyId).eq('status', 'active').not('expiry_date', 'is', null)),
    all(() => supabase.from('hr_training').select('id, employee_id, course_name, expiry_date')
      .eq('company_id', companyId).not('expiry_date', 'is', null)),
    all(() => supabase.from('hr_contracts').select('id, employee_id, contract_type, end_date, status')
      .eq('company_id', companyId).eq('status', 'active').not('end_date', 'is', null)),
    all(() => supabase.from('hr_employee_profiles').select('id, employee_id, probation_end_date')
      .eq('company_id', companyId).not('probation_end_date', 'is', null)),
    includeDisciplinary
      ? all(() => supabase.from('hr_disciplinary').select('id, employee_id, action, valid_until, status')
          .eq('company_id', companyId).not('valid_until', 'is', null))
      : Promise.resolve({ data: [] }),
  ]);
  for (const r of [emps, docs, training, contracts, profiles, disc]) if (r.error) throw r.error;

  // Only people still employed need reminders.
  const active = new Set((emps.data || []).filter(e => e.is_active).map(e => e.id));
  const names = new Map((emps.data || []).map(e => [e.id, fullName(e)]));
  const onlyActive = rows => (rows || []).filter(r => active.has(r.employee_id));

  const items = buildAttentionList({
    documents: onlyActive(docs.data).filter(d => includeDisciplinary || d.category !== 'disciplinary'),
    training: onlyActive(training.data),
    contracts: onlyActive(contracts.data),
    profiles: onlyActive(profiles.data),
    disciplinary: onlyActive(disc.data),
  }, { today, windowDays, includeDisciplinary: !!includeDisciplinary, employeeNames: names });

  return {
    today,
    windowDays,
    headcount: active.size,
    counts: {
      expired: items.filter(i => i.urgency === 'expired').length,
      due: items.filter(i => i.urgency === 'due').length,
      upcoming: items.filter(i => i.urgency === 'upcoming').length,
    },
    items,
  };
}

module.exports = { HR_ROLES, DISCIPLINARY_ROLES, canSeeHr, canSeeDisciplinary, buildHrAttention, fullName };
