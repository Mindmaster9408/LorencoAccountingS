/**
 * Felix — the Firmflow help bot (2026-12-04): wiring + the help articles
 * matching the real Dividends Tax screen. Pure file checks; no database.
 */
const fs = require('fs');
const path = require('path');
const { APPS, rank } = require('../sean/help/knowledge');

const root = path.join(__dirname, '..');
const layout = fs.readFileSync(path.join(root, 'frontend-practice', 'js', 'layout.js'), 'utf8');
const sevco = fs.readFileSync(path.join(root, '..', 'frontend-ecosystem', 'sevco.html'), 'utf8');
const screen = fs.readFileSync(path.join(root, 'frontend-practice', 'dividends.html'), 'utf8') +
  fs.readFileSync(path.join(root, 'frontend-practice', 'js', 'dividends.js'), 'utf8');
const { articles } = JSON.parse(fs.readFileSync(path.join(root, '..', 'docs', 'sevco', 'help', 'firmflow-articles.json'), 'utf8'));

describe('Felix', () => {
  test('is the Firmflow help bot behind the practice module', () => {
    expect(APPS.firmflow).toEqual({ domain: 'FIRMFLOW_HELP', module: 'practice', name: 'Firmflow', bot: 'Felix' });
  });
  test('every Firmflow page loads the shared widget from the layout, reading only the token', () => {
    expect(layout).toContain("app: 'firmflow'");
    expect(layout).toContain('/dashboard/js/app-help-chat.js');
    expect(layout).toMatch(/_loadBellCount\(\);\s*_loadHelpBot\(\);/);
    const block = layout.slice(layout.indexOf('function _loadHelpBot'), layout.indexOf('function onReady'));
    expect(block).not.toMatch(/localStorage\.setItem|sessionStorage|indexedDB/);
  });
  test('SEVCO can review Firmflow articles', () => {
    expect(sevco).toContain('<option value="firmflow">Firmflow (Felix)</option>');
  });
});

describe('Firmflow help articles', () => {
  test('complete in Afrikaans and English, unique slugs, on a Firmflow screen', () => {
    expect(new Set(articles.map(a => a.slug)).size).toBe(articles.length);
    for (const a of articles) {
      for (const L of ['af', 'en']) {
        expect(a[L].title.length).toBeGreaterThan(10);
        expect(a[L].body.length).toBeGreaterThan(100);
      }
      expect(a.screen_url).toMatch(/^\/practice\/[a-z-]+\.html$/);
      expect(fs.existsSync(path.join(root, 'frontend-practice', a.screen_url.replace('/practice/', '')))).toBe(true);
    }
  });
  test('every button / label the dividend articles name is really on the screen', () => {
    const labels = ['Declare dividend', 'Written declaration received', 'Open (not completed)', 'Step back', 'Cancel dividend',
      'History', 'Change', 'OVERDUE', 'Check against Ledger Leo (read-only)', 'Possible match', 'Not set up', 'Not needed',
      'Dividend declared in the books', 'Paid to shareholders (net, from the bank)', 'Dividends Tax paid to SARS (from the bank)'];
    for (const l of labels) expect(screen).toContain(l);
  });
  test('questions find the right article in both languages', () => {
    const lang = L => articles.map(a => ({ slug: a.slug, title: a[L].title, body: a[L].body, tags: a.tags }));
    const top = (L, q) => (rank(lang(L), q)[0] || {}).slug;
    expect(top('af', "Hoe verklaar ek 'n dividend?")).toBe('dividende/verklaar');
    expect(top('en', 'How do I declare a dividend for the shareholders?')).toBe('dividende/verklaar');
    expect(top('af', 'Hoe gaan ek die dividend teen Leo na?')).toBe('dividende/leo-kontrole');
    expect(top('en', 'Made a mistake, how do I step back?')).toBe('dividende/siklus');
  });
});
