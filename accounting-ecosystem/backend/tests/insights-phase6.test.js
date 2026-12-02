/**
 * Insights Phase 6 — getting-started checklist, Wolfie (help bot) setup and
 * the help articles matching the real screen. Pure logic; fictional values.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-that-is-long-enough-abcdefghij';

jest.mock('../modules/accounting/config/database', () => ({ query: jest.fn(), getClient: jest.fn() }));
jest.mock('../config/database', () => ({ supabase: {} }));

const fs = require('fs');
const path = require('path');
const { _internal: G } = require('../modules/insights/services/gettingStartedService');
const { APPS } = require('../sean/help/knowledge');

const html = fs.readFileSync(path.join(__dirname, '..', 'frontend-insights', 'index.html'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '..', 'frontend-insights', 'js', 'insights.js'), 'utf8');
const { articles } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'sevco', 'help', 'insights-articles.json'), 'utf8'));
const decode = s => s.replace(/&amp;/g, '&').replace(/&hellip;/g, '…').replace(/&larr;/g, '←');

describe('getting-started checklist', () => {
  const empty = { hasLedger: false, lastBankDate: null, hasBudget: false, targetCount: 0, minCash: null, alertsOn: false, ownerCount: 0, publishedPacks: 0, fyLabel: 'FY2027' };
  test('a new company: 0 of 7, every step has a way to fix it', () => {
    const c = G.buildChecklist(empty, '2026-12-02');
    expect(c).toMatchObject({ done: 0, total: 7, complete: false });
    expect(c.items.map(i => i.key)).toEqual(['ledger', 'bank', 'budget', 'targets', 'min_cash', 'owner', 'pack']);
    for (const i of c.items) expect(i.action && i.action.label && i.action.target).toBeTruthy();
    expect(c.items.find(i => i.key === 'owner').detail).toMatch('Owner (read-only, Insights only)');
  });
  test('views it points to exist in the page', () => {
    for (const i of G.buildChecklist(empty, '2026-12-02').items.filter(x => x.action.kind === 'view')) {
      expect(js).toContain(`view === '${i.action.target}'`);
    }
  });
  test('bank counts as up to date for 45 days', () => {
    expect(G.buildChecklist({ ...empty, lastBankDate: '2026-10-18' }, '2026-12-02').items[1].done).toBe(true);    // 45 days
    expect(G.buildChecklist({ ...empty, lastBankDate: '2026-10-17' }, '2026-12-02').items[1]).toMatchObject({ done: false });
    expect(G.buildChecklist({ ...empty, lastBankDate: '2026-10-17' }, '2026-12-02').items[1].detail).toMatch('46 days old');
  });
  test('everything in place → complete', () => {
    const c = G.buildChecklist({ hasLedger: true, lastBankDate: '2026-11-30', hasBudget: true, targetCount: 3, minCash: 0, alertsOn: true, ownerCount: 1, publishedPacks: 2, fyLabel: 'FY2027' }, '2026-12-02');
    expect(c).toMatchObject({ done: 7, complete: true });
  });
});

describe('Wolfie', () => {
  test('is the Insights help bot behind the insights module', () => {
    expect(APPS.insights).toEqual({ domain: 'INSIGHTS_HELP', module: 'insights', name: 'Insights', bot: 'Wolfie' });
    expect(js).toContain("app: 'insights'");
    expect(js).toContain('tokenKey: TOKEN_KEY');
    expect(js).toContain('/dashboard/js/app-help-chat.js');
  });
  test('SEVCO can review Insights articles', () => {
    const sevco = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend-ecosystem', 'sevco.html'), 'utf8');
    expect(sevco).toContain('<option value="insights">Insights (Wolfie)</option>');
  });
});

describe('help articles', () => {
  test('complete in Afrikaans and English, unique slugs, numbered steps', () => {
    expect(articles.length).toBeGreaterThanOrEqual(20);
    expect(new Set(articles.map(a => a.slug)).size).toBe(articles.length);
    for (const a of articles) {
      for (const L of ['af', 'en']) {
        expect(a[L].title.length).toBeGreaterThan(5);
        expect(a[L].body).toMatch(/^1\. /);
      }
      expect(a.tags.length).toBeGreaterThan(3);
    }
  });
  test('every button / heading the articles name is really on the page', () => {
    const page = decode(html);
    const labels = ['+ New pack', 'Save draft', 'Preview figures', 'Publish…', 'Download PDF', 'Withdraw…', '+ New budget', 'Fill from last year…',
      'Budget vs actual', 'Change log', "Preview last month's alert", '+ New group', 'Eliminations', 'Group packs', '+ Line', 'Save elimination',
      '+ New group pack', 'Publish (freeze figures)', 'Add line', "Check this week's low-cash e-mail", 'Save settings', 'Show the facts',
      'Show each account', 'Show each company', 'Minimum cash to keep', 'Best case', 'Worst case', 'Getting started', 'Monthly alert e-mail',
      'Questions & comments', 'Your own forecast lines', 'Forecast settings', 'What changed', 'Report packs', 'Budgets',
      'Targets', 'Forecast', 'Custom…', 'Last 12 full months', 'Cash & 12-month forecast', 'Delete draft', 'Clear',
      // Phase 7 + 8
      'Save targets', 'Budget vs actual', 'Show more', 'Every month, automatically', 'What would happen this month?', 'Forecast for'];
    const text = articles.map(a => a.af.body + a.en.body).join('\n');
    for (const l of labels) {
      expect({ label: l, onPage: page.includes(l) }).toEqual({ label: l, onPage: true });
      expect({ label: l, inArticles: text.includes(l) || ['Report packs', 'Budgets', 'Targets', 'Forecast'].includes(l) }).toEqual({ label: l, inArticles: true });
    }
  });
});
