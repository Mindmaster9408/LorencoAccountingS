/**
 * Assets Phase 2 — depreciation + disposal maths, Phase 2 validation, reminder e-mail.
 */
jest.mock('../config/database', () => ({ supabase: {} }));

const C = require('../modules/assets/services/depreciationCalc');
const V = require('../modules/assets/validation');
const { _internal: R } = require('../modules/assets/services/reminderService');

const base = {
  depreciation_method: 'straight_line', purchase_cost: 120000, residual_value: 0, useful_life_months: 60,
  depreciation_start_date: '2026-01-15', leo_asset_account_id: 1, leo_accum_account_id: 2, leo_expense_account_id: 3,
  status: 'active',
};
const total = rows => Math.round(rows.reduce((s, r) => s + r.amount, 0) * 100) / 100;

describe('straight-line', () => {
  test('R2 000 a month, full month in the start month', () => {
    const s = C.buildSchedule(base, new Map(), '2026-11');
    expect(s.rows[0]).toMatchObject({ period: '2026-01', amount: 2000, accumulated: 2000, carrying: 118000 });
    expect(s.rows).toHaveLength(11);
    expect(s.pending).toHaveLength(11);
  });
  test('rounding: last month takes the remainder, total = cost − residual exactly', () => {
    const a = { ...base, purchase_cost: 10000, residual_value: 1000, useful_life_months: 7 };
    const s = C.buildSchedule(a, new Map(), '2030-12');
    expect(s.rows).toHaveLength(7);
    expect(s.rows[0].amount).toBe(1285.71);
    expect(total(s.rows)).toBe(9000);
    expect(s.rows[6].carrying).toBe(1000);
  });
  test('stops when fully depreciated', () => {
    expect(C.buildSchedule({ ...base, useful_life_months: 3 }, new Map(), '2027-12').rows).toHaveLength(3);
  });
  test('posted months are used as posted; only the rest is pending', () => {
    const posted = new Map([['2026-01', 2000], ['2026-02', 2000]]);
    const s = C.buildSchedule(base, posted, '2026-04');
    expect(s.pending).toEqual(['2026-03', '2026-04']);
    expect(s.accumulated).toBe(8000);
  });
  test('opening balance: posts from the month after the "as of" date; life counts from start', () => {
    const a = { ...base, opening_accumulated_depreciation: 20000, opening_as_of_date: '2026-10-31' };
    const s = C.buildSchedule(a, new Map(), '2026-12');
    expect(s.rows.map(r => r.period)).toEqual(['2026-11', '2026-12']);
    expect(s.rows[0]).toMatchObject({ amount: 2000, accumulated: 22000 });
  });
  test('no depreciation in the month of disposal', () => {
    const a = { ...base, status: 'sold', disposed_date: '2026-04-10' };
    expect(C.buildSchedule(a, new Map(), '2026-11').rows.map(r => r.period)).toEqual(['2026-01', '2026-02', '2026-03']);
  });
});

describe('reducing balance', () => {
  test('rate on carrying value, never below residual', () => {
    const a = { ...base, depreciation_method: 'reducing_balance', reducing_rate_pct: 24, useful_life_months: null, residual_value: 100000 };
    const s = C.buildSchedule(a, new Map(), '2027-12');
    expect(s.rows[0].amount).toBe(2400);                       // 120 000 × 24% ÷ 12
    expect(s.rows[1].amount).toBe(2352);                       // 117 600 × 2%
    expect(s.rows[s.rows.length - 1].carrying).toBeGreaterThanOrEqual(100000);
    expect(s.accumulated).toBeLessThanOrEqual(20000);
  });
});

describe('eligibility', () => {
  test('reasons', () => {
    expect(C.eligibility(base)).toBeNull();
    expect(C.eligibility({ ...base, depreciation_method: 'none' })).toBe('no depreciation method');
    expect(C.eligibility({ ...base, leo_accum_account_id: null })).toBe('Leo accounts not linked');
    expect(C.eligibility({ ...base, purchase_cost: 0 })).toBe('no purchase cost');
  });
  test('month helpers', () => {
    expect(C.lastCompleteMonth('2026-12-01')).toBe('2026-11');
    expect(C.lastCompleteMonth('2027-01-15')).toBe('2026-12');
    expect(C.lastDayOf('2028-02')).toBe('2028-02-29');
  });
});

describe('disposal journal', () => {
  const settings = { disposal_clearing_account_id: 8, disposal_gain_loss_account_id: 9 };
  const bal = lines => Math.round(lines.reduce((s, l) => s + l.debit - l.credit, 0) * 100) / 100;
  test('loss: cost 120 000, accumulated 50 000, sold for 60 000 → loss 10 000', () => {
    const { lines, gainLoss } = C.buildDisposalLines({ ...base, disposal_amount: 60000 }, 50000, settings);
    expect(gainLoss).toBe(-10000);
    expect(bal(lines)).toBe(0);
    expect(lines.find(l => l.accountId === 9)).toMatchObject({ debit: 10000, credit: 0 });
    expect(lines.find(l => l.accountId === 1)).toMatchObject({ credit: 120000 });
  });
  test('profit and scrapped (no proceeds)', () => {
    const p = C.buildDisposalLines({ ...base, disposal_amount: 80000 }, 50000, settings);
    expect(p.gainLoss).toBe(10000);
    expect(bal(p.lines)).toBe(0);
    const s = C.buildDisposalLines({ ...base, disposal_amount: 0 }, 120000, settings);
    expect(s.gainLoss).toBe(0);
    expect(s.lines).toHaveLength(2);
    expect(bal(s.lines)).toBe(0);
  });
});

describe('Phase 2 validation', () => {
  test('method needs life / rate / cost; opening needs date and fits', () => {
    expect(V.crossCheck('asset', { depreciation_method: 'straight_line', purchase_cost: 100 })).toContain('straight-line depreciation needs useful_life_months');
    expect(V.crossCheck('asset', { depreciation_method: 'reducing_balance', purchase_cost: 100 })).toContain('reducing balance needs reducing_rate_pct');
    expect(V.crossCheck('asset', { depreciation_method: 'straight_line', useful_life_months: 12 })).toContain('depreciation needs a purchase cost');
    const e = V.crossCheck('asset', { purchase_cost: 100, residual_value: 10, opening_accumulated_depreciation: 95 });
    expect(e).toEqual(expect.arrayContaining([expect.stringMatching(/needs the date/), expect.stringMatching(/may not exceed/)]));
  });
  test('field groups', () => {
    expect(V.LEO_FIELDS).toContain('leo_expense_account_id');
    expect(V.FROZEN_AFTER_DISPOSAL).toEqual(expect.arrayContaining(['status', 'purchase_cost', 'leo_asset_account_id']));
  });
});

describe('reminder e-mail', () => {
  test('lists expired and due items, escapes names', () => {
    const m = R.renderReminder('Acme <Pty>', [
      { app: 'Assets', who: 'Bakkie · CA 1', what: 'licence_disc', date: '2026-11-20', urgency: 'expired' },
      { app: 'HR', who: 'Jane', what: 'training: First aid', date: '2026-12-10', urgency: 'due' },
    ], 'https://example.test/dashboard');
    expect(m.subject).toBe('Acme <Pty>: 1 expired, 1 due soon (Lorenco Ecosystem)');
    expect(m.html).toContain('Acme &lt;Pty&gt;');
    expect(m.html).toContain('licence disc');
    expect(m.text).toMatch(/EXPIRED +Assets/);
  });
});
