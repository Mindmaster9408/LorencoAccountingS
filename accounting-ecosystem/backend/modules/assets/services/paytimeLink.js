'use strict';

/**
 * Assets ↔ Paytime (READ ONLY): the assigned employee's company-car fringe
 * benefit, shown on the vehicle. Values come from Paytime's own pure helpers
 * (payroll/services/companyCar.js — imported, never changed), so the figure is
 * the one on the payslip. Nothing is written to Paytime.
 */
const { supabase } = require('../../../config/database');
const car = require('../../payroll/services/companyCar');

async function companyCarFor(companyId, employeeId, periodKey) {
  if (!employeeId) return null;
  const { data, error } = await supabase.from('employee_company_cars')
    .select('id, description, determined_value, maintenance_plan, business_use_80, start_period, end_period')
    .eq('company_id', companyId).eq('employee_id', employeeId);
  if (error) {
    if (/does not exist|schema cache/i.test(error.message || '')) return null;   // Paytime table not there
    throw error;
  }
  const current = (data || []).filter(c => car.appliesTo(c, periodKey));
  if (!current.length) return { current: [], hasHistory: (data || []).length > 0 };
  return {
    current: current.map(c => ({
      description: c.description, determinedValue: Number(c.determined_value),
      maintenancePlan: !!c.maintenance_plan, businessUse80: !!c.business_use_80,
      monthlyValue: car.monthlyValue(c), taxablePercentage: car.taxablePercentage(c),
      from: c.start_period, to: c.end_period,
    })),
    hasHistory: true,
  };
}

module.exports = { companyCarFor };
