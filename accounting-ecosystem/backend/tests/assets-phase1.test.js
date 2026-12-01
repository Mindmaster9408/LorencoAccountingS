/**
 * Assets Phase 1 — pure logic: service due, attention list, metrics,
 * validation and meter history, plus the shared date helpers.
 */
const { computeServiceDue, buildAssetAttention, computeAssetMetrics, monthlyCosts } = require('../modules/assets/services/fleetService');
const V = require('../modules/assets/validation');
const { addMonths } = require('../shared/utils/expiry');
const { cleanRecord } = require('../shared/utils/fieldSpec');

const today = '2026-12-01';

describe('shared helpers', () => {
  test('addMonths clamps to month end', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2028-01-31', 1)).toBe('2028-02-29');
    expect(addMonths('2026-11-15', 3)).toBe('2027-02-15');
  });
  test('fieldSpec bool + whitelist', () => {
    const spec = { a: { type: 'bool' }, b: { type: 'text', max: 5 } };
    expect(cleanRecord(spec, { a: 'false', b: 'x', company_id: 9 }).value).toEqual({ a: false, b: 'x' });
    expect(cleanRecord(spec, { a: 'maybe' }).errors).toEqual(['a must be true or false']);
  });
});

describe('computeServiceDue', () => {
  test('no history → due now', () => {
    expect(computeServiceDue({ interval_months: 12, is_active: true }, 1000, today).urgency).toBe('due');
  });
  test('by date: overdue, due, upcoming, ok', () => {
    const s = d => ({ interval_months: 12, last_service_date: d, is_active: true });
    expect(computeServiceDue(s('2025-11-01'), null, today)).toMatchObject({ dueDate: '2026-11-01', urgency: 'expired' });
    expect(computeServiceDue(s('2025-12-10'), null, today).urgency).toBe('due');
    expect(computeServiceDue(s('2026-01-20'), null, today).urgency).toBe('upcoming');
    expect(computeServiceDue(s('2026-06-01'), null, today).urgency).toBe('ok');
  });
  test('by km: worst of date and meter wins', () => {
    const s = { interval_months: 12, interval_meter: 15000, last_service_date: '2026-06-01', last_service_meter: 100000, is_active: true };
    expect(computeServiceDue(s, 110000, today)).toMatchObject({ dueMeter: 115000, meterLeft: 5000, urgency: 'ok' });
    expect(computeServiceDue(s, 113000, today).urgency).toBe('upcoming');   // within 3× 1500 band
    expect(computeServiceDue(s, 114000, today).urgency).toBe('due');        // within 1500
    expect(computeServiceDue(s, 115200, today)).toMatchObject({ meterLeft: -200, urgency: 'expired' });
  });
  test('paused schedule is ok', () => {
    expect(computeServiceDue({ interval_months: 1, last_service_date: '2020-01-01', is_active: false }, null, today).urgency).toBe('ok');
  });
});

describe('buildAssetAttention', () => {
  test('renewals + services, disposed assets skipped, sorted', () => {
    const items = buildAssetAttention({
      assets: [
        { id: 1, name: 'Bakkie', registration_number: 'CA 123', status: 'active' },
        { id: 2, name: 'Old truck', status: 'sold' },
      ],
      renewals: [
        { id: 10, asset_id: 1, renewal_type: 'licence_disc', expiry_date: '2026-11-20', status: 'active' },
        { id: 11, asset_id: 1, renewal_type: 'insurance', expiry_date: '2027-06-01', status: 'active' },
        { id: 12, asset_id: 1, renewal_type: 'roadworthy', expiry_date: '2026-11-01', status: 'replaced' },
        { id: 13, asset_id: 2, renewal_type: 'licence_disc', expiry_date: '2026-11-01', status: 'active' },
      ],
      schedules: [{ id: 20, asset_id: 1, name: 'Service', interval_meter: 10000, last_service_meter: 50000, is_active: true }],
      meters: new Map([[1, 59500]]),
    }, { today });
    expect(items.map(i => `${i.kind}:${i.sourceId}:${i.urgency}`)).toEqual(['renewal:10:expired', 'service:20:due']);
    expect(items[0].assetName).toBe('Bakkie · CA 123');
  });
});

describe('computeAssetMetrics', () => {
  test('costs, distance, cost/km and full-tank L/100km', () => {
    const m = computeAssetMetrics({
      from: '2026-01-01', to: '2026-12-01',
      fuel: [
        { fill_date: '2026-02-01', litres: 50, cost: 1000, meter_reading: 10000, full_tank: true },
        { fill_date: '2026-02-10', litres: 20, cost: 400, meter_reading: 10300, full_tank: false },
        { fill_date: '2026-02-20', litres: 40, cost: 800, meter_reading: 10600, full_tank: true },
      ],
      services: [{ service_date: '2026-03-01', cost: 2800 }],
      renewals: [{ cost: 500 }],
      readings: [
        { reading_date: '2025-12-15', reading: 9800 },
        { reading_date: '2026-02-01', reading: 10000 },
        { reading_date: '2026-11-30', reading: 12800 },
      ],
    });
    expect(m).toMatchObject({ fuelCost: 2200, serviceCost: 2800, renewalCost: 500, totalCost: 5500, distance: 3000, litres: 110 });
    expect(m.costPerUnit).toBeCloseTo(1.83, 2);
    expect(m.litresPer100).toBe(10);   // 60 L over 600 km
  });
  test('a fill without a reading breaks the efficiency chain', () => {
    const m = computeAssetMetrics({ from: '2026-01-01', to: '2026-12-01', fuel: [
      { fill_date: '2026-02-01', litres: 50, cost: 1, meter_reading: 1000, full_tank: true },
      { fill_date: '2026-02-05', litres: 30, cost: 1, meter_reading: null, full_tank: true },
      { fill_date: '2026-02-09', litres: 40, cost: 1, meter_reading: 1500, full_tank: true },
    ] });
    expect(m.litresPer100).toBeNull();
    expect(m.distance).toBeNull();
  });
  test('monthlyCosts groups by month', () => {
    const r = monthlyCosts({ fuel: [{ fill_date: '2026-02-01', cost: 100 }, { fill_date: '2026-02-20', cost: 50 }], services: [{ service_date: '2026-03-05', cost: 200 }] });
    expect(r).toEqual([
      { month: '2026-02', fuel: 150, service: 0, renewal: 0, total: 150 },
      { month: '2026-03', fuel: 0, service: 200, renewal: 0, total: 200 },
    ]);
  });
});

describe('asset validation', () => {
  test('asset needs type + name; sold needs a date', () => {
    expect(V.cleanRecord('asset', {}).errors).toEqual(expect.arrayContaining(['asset_type is required', 'name is required']));
    expect(V.crossCheck('asset', { status: 'sold' })).toContain('a disposed or sold asset needs a disposed_date');
  });
  test('schedule needs an interval; logs not in the future', () => {
    expect(V.crossCheck('schedule', { name: 'x' })).toContain('give an interval in months and/or km/hours');
    expect(V.crossCheck('fuel', { fill_date: '2026-12-02' }, { today })).toContain('fill_date may not be in the future');
  });
  test('meter must fit history', () => {
    const h = [{ reading_date: '2026-10-01', reading: 1000 }, { reading_date: '2026-11-01', reading: 2000 }];
    expect(V.checkMeterFits(h, '2026-11-15', 2500)).toBeNull();
    expect(V.checkMeterFits(h, '2026-11-15', 1500)).toMatch(/lower than 2000/);
    expect(V.checkMeterFits(h, '2026-10-15', 2500)).toMatch(/higher than 2000/);
  });
});
