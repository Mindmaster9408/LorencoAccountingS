'use strict';

/**
 * Ledger Leo guided setup ("Getting started"), 2026-12-01. Fictional data only.
 * Statuses are computed from real data; only "does not apply" answers are stored.
 */

const fs = require('fs');
const path = require('path');

jest.mock('../config/database', () => ({ supabase: {} }));

const { decideSteps, validateDecision, DECISIONS } = require('../modules/accounting/services/onboardingService');

const ROOT = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const READY_COMPANY = {
  company_name: 'Fiktiewe Bakkery (Pty) Ltd', financial_year_end: 'February', contact_email: 'info@example.test',
  registration_number: '2020/000000/07', is_vat_registered: true, vat_number: '4000000000', vat_period: 'bi-monthly',
  address_street: '1 Voorbeeldstraat', address_city: 'Pretoria', bank_name: 'Voorbeeldbank', bank_account_number: '000111222',
};
const READY = {
  company: READY_COMPANY, accountCount: 95, roleWarnings: [], vatRateCount: 4,
  bankAccountCount: 1, linkedBankAccountCount: 1, openingFinalizedCount: 1, openingOpenCount: 0, decisions: {},
};
const step = (result, key) => result.steps.find(s => s.key === key);

describe('decideSteps', () => {
  test('a fully set-up company is complete (6/6)', () => {
    const r = decideSteps(READY);
    expect(r.steps.map(s => s.key)).toEqual(['company', 'vat', 'chart', 'bank', 'opening_balances', 'invoicing']);
    expect(r.steps.every(s => s.status === 'done')).toBe(true);
    expect(r.summary).toEqual({ done: 6, total: 6, complete: true, nextStep: null });
  });

  test('a brand-new company: nothing done, next step = company', () => {
    const r = decideSteps({ company: { company_name: 'Nuwe Klant' }, accountCount: 0, decisions: {} });
    expect(r.summary.done).toBe(0);
    expect(r.summary.complete).toBe(false);
    expect(r.summary.nextStep).toBe('company');
    expect(step(r, 'company').missing).toEqual(['Financial year end', 'Contact e-mail']);
    expect(step(r, 'chart').canProvisionDefault).toBe(true);
    expect(step(r, 'bank').blockedBy).toBe('chart');
    expect(step(r, 'opening_balances').blockedBy).toBe('chart');
  });

  test('VAT: not registered is NOT done until confirmed', () => {
    const company = { ...READY_COMPANY, is_vat_registered: false };
    expect(step(decideSteps({ ...READY, company }), 'vat').status).toBe('todo');
    const confirmed = step(decideSteps({ ...READY, company, decisions: { vat: { decision: 'not_registered' } } }), 'vat');
    expect(confirmed.status).toBe('skipped');
    expect(confirmed.decisions).toEqual([{ value: 'not_registered', label: 'We are not VAT registered', chosen: true }]);
  });

  test('VAT: registered needs number, cycle and VAT rates; the old "not registered" answer is ignored', () => {
    const company = { ...READY_COMPANY, vat_number: '', vat_period: null };
    const s = step(decideSteps({ ...READY, company, vatRateCount: 0, decisions: { vat: { decision: 'not_registered' } } }), 'vat');
    expect(s.status).toBe('todo');
    expect(s.missing).toHaveLength(3);
    expect(s.canSeedVatRates).toBe(true);
    expect(s.decisions).toEqual([]);
  });

  test('chart: account-role warnings keep the step open', () => {
    const s = step(decideSteps({ ...READY, roleWarnings: ['VAT Input: no account set'] }), 'chart');
    expect(s.status).toBe('todo');
    expect(s.missing).toEqual(['VAT Input: no account set']);
  });

  test('bank: an unlinked bank account is not enough', () => {
    const s = step(decideSteps({ ...READY, linkedBankAccountCount: 0 }), 'bank');
    expect(s.status).toBe('todo');
    expect(s.link).toBe('/accounting/bank.html');
    expect(step(decideSteps({ ...READY, bankAccountCount: 0, linkedBankAccountCount: 0 }), 'bank').link)
      .toBe('/accounting/bank.html?setup=add-bank-account');
  });

  test('opening balances: draft batch = in progress (the "new business" answer is not offered)', () => {
    const s = step(decideSteps({ ...READY, openingFinalizedCount: 0, openingOpenCount: 1 }), 'opening_balances');
    expect(s.status).toBe('in_progress');
    expect(s.decisions).toEqual([]);
  });

  test('opening balances: "new business" counts as finished', () => {
    const r = decideSteps({ ...READY, openingFinalizedCount: 0, decisions: { opening_balances: { decision: 'new_business' } } });
    expect(step(r, 'opening_balances').status).toBe('skipped');
    expect(r.summary.complete).toBe(true);
  });

  test('opening balances: existing clients can say "already entered with a journal"', () => {
    const r = decideSteps({ ...READY, openingFinalizedCount: 0, decisions: { opening_balances: { decision: 'entered_by_journal' } } });
    const s = step(r, 'opening_balances');
    expect(s.status).toBe('skipped');
    expect(s.detail).toMatch(/journal/);
    expect(s.decisions.map(o => [o.value, o.chosen])).toEqual([['new_business', false], ['entered_by_journal', true]]);
  });

  test('invoicing: needs address, e-mail and banking details (the canonical bank_* columns)', () => {
    const company = { ...READY_COMPANY, bank_account_number: null, account_number: '999' };
    const s = step(decideSteps({ ...READY, company }), 'invoicing');
    expect(s.status).toBe('todo');
    expect(s.missing).toEqual(['Banking details for customers to pay into']);
    const skipped = step(decideSteps({ ...READY, company, decisions: { invoicing: { decision: 'not_used' } } }), 'invoicing');
    expect(skipped.status).toBe('skipped');
    expect(skipped.missing).toEqual([]);
  });

  test('a complete invoicing setup wins over an old "not used" answer', () => {
    const s = step(decideSteps({ ...READY, decisions: { invoicing: { decision: 'not_used' } } }), 'invoicing');
    expect(s.status).toBe('done');
    expect(s.decisions).toEqual([]);
  });
});

describe('validateDecision', () => {
  test('only the three allowed answers', () => {
    for (const [stepKey, answers] of Object.entries(DECISIONS)) {
      for (const decision of Object.keys(answers)) expect(() => validateDecision(stepKey, decision)).not.toThrow();
    }
    expect(() => validateDecision('vat', 'toString')).toThrow(/Invalid answer/);
    expect(() => validateDecision('vat', undefined)).toThrow(/Invalid answer/);
    expect(() => validateDecision('chart', 'skip')).toThrow(/cannot be marked/);
    expect(() => validateDecision('bank', 'none')).toThrow(/cannot be marked/);
    expect(() => validateDecision('vat', 'new_business')).toThrow(/Invalid answer/);
    expect(() => validateDecision('__proto__', 'x')).toThrow(/cannot be marked/);
  });

  test('migration CHECK mirrors the service', () => {
    const sql = read('backend/config/migrations/200_leo_setup_decisions.sql');
    for (const [stepKey, answers] of Object.entries(DECISIONS)) {
      expect(sql).toContain(`step = '${stepKey}'`);
      for (const decision of Object.keys(answers)) expect(sql).toContain(`'${decision}'`);
    }
    expect(sql).toMatch(/UNIQUE \(company_id, step\)/);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS/);
  });
});

describe('wiring', () => {
  test('routes: status is read-only for viewers, answers need admin/accountant', () => {
    const src = read('backend/modules/accounting/routes/onboarding.js');
    expect(src).toMatch(/router\.get\('\/status', authenticate, hasPermission\('company\.view'\)/);
    expect(src).toMatch(/router\.post\('\/decisions', authenticate, authorize\('admin', 'accountant'\)/);
    expect(src).toMatch(/router\.delete\('\/decisions\/:step', authenticate, authorize\('admin', 'accountant'\)/);
    expect(read('backend/modules/accounting/index.js')).toMatch(/router\.use\('\/onboarding', require\('\.\/routes\/onboarding'\)\)/);
  });

  test('Leo company page writes banking to the columns invoices read', () => {
    const src = read('backend/modules/accounting/routes/company.js');
    // 2026-12-04: one BANK_FIELDS map (sent empty = cleared) — see tests/leo-bank-details.test.js
    expect(src).toMatch(/accountNumber: 'bank_account_number'/);
    expect(src).toMatch(/branchCode: 'bank_branch_code'/);
    expect(src).toMatch(/accountHolder: 'bank_account_holder'/);
    expect(src).not.toMatch(/updates\.account_number\s*=/);
    expect(read('backend/modules/accounting/services/invoicePdfService.js')).toMatch(/company\.bank_account_number/);
  });

  test('pages: getting-started has no browser storage writes; dashboard banner + nav link exist', () => {
    const gs = read('frontend-accounting/getting-started.html');
    expect(gs).not.toMatch(/localStorage\.setItem|sessionStorage|safeLocalStorage|indexedDB/);
    expect(gs).toMatch(/\/onboarding\/status/);
    expect(read('frontend-accounting/dashboard.html')).toMatch(/loadSetupBanner\(\)/);
    expect(read('frontend-accounting/js/navigation.js')).toMatch(/getting-started\.html/);
    expect(read('frontend-accounting/bank.html')).toMatch(/setup'\) === 'add-bank-account'\) showAddBankModal\(\)/);
  });
});
