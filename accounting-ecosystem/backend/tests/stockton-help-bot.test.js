/**
 * Hazel — the Stockton help bot (2026-12-04): wiring + the help articles
 * matching the real Stockton screen. Pure file checks; no database.
 */
const fs = require('fs');
const path = require('path');
const { APPS, rank } = require('../sean/help/knowledge');

const root = path.join(__dirname, '..');
const screen = fs.readFileSync(path.join(root, 'frontend-inventory', 'index.html'), 'utf8');
const sevco = fs.readFileSync(path.join(root, '..', 'frontend-ecosystem', 'sevco.html'), 'utf8');
const { articles } = JSON.parse(fs.readFileSync(path.join(root, '..', 'docs', 'sevco', 'help', 'stockton-articles.json'), 'utf8'));

describe('Hazel', () => {
  test('is the Stockton help bot behind the inventory module', () => {
    expect(APPS.stockton).toEqual({ domain: 'STOCKTON_HELP', module: 'inventory', name: 'Stockton', bot: 'Hazel' });
  });
  test('the Stockton screen loads the shared widget, reading only the token', () => {
    expect(screen).toContain("app: 'stockton'");
    expect(screen).toContain('/dashboard/js/app-help-chat.js');
    expect(screen).toMatch(/catch\(e\) \{\}\s*loadHelpBot\(\);/);
    const block = screen.slice(screen.indexOf('function loadHelpBot'), screen.indexOf('// INIT'));
    expect(block).not.toMatch(/localStorage\.setItem|sessionStorage|indexedDB/);
  });
  test('SEVCO can review Stockton articles', () => {
    expect(sevco).toContain('<option value="stockton">Stockton (Hazel)</option>');
  });
});

describe('Stockton help articles', () => {
  test('complete in Afrikaans and English, unique slugs, on the Stockton screen', () => {
    expect(new Set(articles.map(a => a.slug)).size).toBe(articles.length);
    for (const a of articles) {
      for (const L of ['af', 'en']) {
        expect(a[L].title.length).toBeGreaterThan(10);
        expect(a[L].body.length).toBeGreaterThan(100);
      }
      expect(a.screen_url).toBe('/inventory/index.html');
    }
  });
  test('every tab / button / label the articles name is really on the screen', () => {
    const labels = ['+ Add Item', 'Opening Stock', 'Cost Price', 'Save Item', '⬆ Import CSV', '⬇ Download template',
      '+ Create PO', 'Receive Stock', 'Received', '🔄 Transfers', '+ New Transfer', 'Create Transfer', 'Ship (Mark In Transit)',
      '📦 Stock Counts', '+ Start Count', 'Create Session &amp; Generate Lines', '📋 View/Count', 'Submit for Approval',
      '📋 BOMs', '+ Create BOM', 'Save BOM', '✓ Activate this BOM', '⚙️ Work Orders', '+ New Work Order', 'Create Work Order',
      'Release', 'Issue Materials', 'Receive & Complete', '📒 Ledger Leo', 'Switch on', 'Create opening journal',
      'Create journals now', 'Movements', 'Location'];
    for (const l of labels) expect(screen).toContain(l);
  });
  test('questions find the right article in both languages', () => {
    const lang = L => articles.map(a => ({ slug: a.slug, title: a[L].title, body: a[L].body, tags: a.tags }));
    const top = (L, q) => (rank(lang(L), q)[0] || {}).slug;
    expect(top('af', "Hoe doen ek 'n voorraadtelling?")).toBe('telling/voorraadtelling');
    expect(top('en', 'How do I do a stocktake?')).toBe('telling/voorraadtelling');
    expect(top('af', 'Hoe laai ek al my items uit Excel op?')).toBe('items/invoer');
    expect(top('en', 'How do I receive a delivery from my supplier?')).toBe('aankope/bestel-en-ontvang');
    expect(top('af', 'Hoe skuif ek voorraad na die ander pakhuis?')).toBe('pakhuise/oordrag');
    expect(top('en', 'How do I manufacture bread with a recipe?')).toBe('vervaardiging/werkorder');
    expect(top('af', 'Hoe koppel ek Stockton aan Leo?')).toBe('leo/koppeling');
  });
});
