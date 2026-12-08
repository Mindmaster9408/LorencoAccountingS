'use strict';

// 2026-12-07 (Ruan): "Create … now" buttons under help-bot answers — Lenny (Leo),
// Pip (Paytime), Wolfie (Insights), Felix (Firmflow), Hazel (Stockton).
// Each action links to <page>?do=<key>; the shared /dashboard/js/help-do.js clicks
// the page's own button marked data-help-do="<key>" (opening its tab first via
// data-help-open when needed).
// Guard: every action points at a real help article, a real page, and exactly one
// marked button on that page — a renamed/removed button or article fails here
// instead of leaving a dead button in a bot.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const BOTS = [
  { name: 'Lenny', config: 'frontend-accounting/js/navigation.js', articles: 'leo', count: 15 },
  { name: 'Pip', config: 'frontend-payroll/js/help-chat.js', articles: 'paytime', count: 2 },
  { name: 'Felix', config: 'backend/frontend-practice/js/layout.js', articles: 'firmflow', count: 1 },
  { name: 'Wolfie', config: 'backend/frontend-insights/js/insights.js', articles: 'insights', count: 3 },
  { name: 'Hazel', config: 'backend/frontend-inventory/index.html', articles: 'stockton', count: 6 },
];

// URL path → file on disk
const PAGE_DIRS = {
  '/accounting/': 'frontend-accounting/',
  '/payroll/': 'frontend-payroll/',
  '/practice/': 'backend/frontend-practice/',
  '/insights/': 'backend/frontend-insights/',
  '/inventory/': 'backend/frontend-inventory/',
};
function pageFile(pathname) {
  const base = Object.keys(PAGE_DIRS).find(b => pathname.startsWith(b));
  if (!base) return null;
  const rest = pathname.slice(base.length) || 'index.html';
  return PAGE_DIRS[base] + rest;
}

function actionsOf(src) {
  return [...src.matchAll(/'([a-z0-9-]+\/[a-z0-9-]+)':\s*\{\s*url:\s*'([^']+)',\s*AF:\s*("[^"]+"|'[^']+'),\s*EN:\s*'([^']+)'/g)]
    .map(m => ({ slug: m[1], url: m[2], af: m[3].slice(1, -1), en: m[4] }));
}

const rows = [];
for (const bot of BOTS) {
  const { articles } = require(`../../docs/sevco/help/${bot.articles}-articles.json`);
  const actions = actionsOf(read(bot.config));
  test(`${bot.name} has ${bot.count} action(s)`, () => expect(actions.length).toBe(bot.count));
  actions.forEach(a => rows.push([bot.name, a.slug, a, articles]));
}

test.each(rows)('%s %s → real article, page and one marked button', (_bot, _slug, a, articles) => {
  expect(articles.some(x => x.slug === a.slug)).toBe(true);
  const u = new URL(a.url, 'https://x');
  const key = u.searchParams.get('do');
  expect(key).toMatch(/^[a-z-]{1,40}$/);
  const file = pageFile(u.pathname);
  expect(file).not.toBeNull();
  const page = read(file);
  expect(page.split(`data-help-do="${key}"`).length - 1).toBe(1);
  // a tab to open first must exist on the page
  const btn = page.slice(page.indexOf(`data-help-do="${key}"`) - 300, page.indexOf(`data-help-do="${key}"`) + 300);
  const open = (btn.match(/data-help-open="([^"]+)"/) || [])[1];
  if (open) {
    const sel = open.replace(/&quot;/g, '"');
    if (sel.startsWith('#')) expect(page).toContain(`id="${sel.slice(1)}"`);
    else expect(page).toContain(sel.replace(/^\[onclick="/, 'onclick="').replace(/"\]$/, '"'));
  }
  expect(a.af.length).toBeGreaterThan(3);
  expect(a.en.length).toBeGreaterThan(3);
});

test('every widget only renders same-site action links', () => {
  expect(read('frontend-ecosystem/js/app-help-chat.js')).toMatch(/var actUrl = act \? safeUrl\(act\.url\) : ''/);
  expect(read('frontend-payroll/js/help-chat.js')).toMatch(/var actUrl = act && \/\^\\\/\[a-z0-9\]\/i\.test\(act\.url\) \? act\.url : ''/);
});

test('help-do.js strips the flag, validates the key and never clicks a hidden button', () => {
  const src = read('frontend-ecosystem/js/help-do.js');
  expect(src).toMatch(/qs\.delete\('do'\)/);
  expect(src).toMatch(/\^\[a-z-\]\{1,40\}\$/);
  expect(src).toMatch(/el\.offsetParent !== null/);
  expect(src).not.toMatch(/localStorage|sessionStorage|indexedDB/);
});

test('every widget loader pulls in help-do.js when ?do= is present', () => {
  for (const f of ['frontend-accounting/js/navigation.js', 'frontend-ecosystem/js/app-help-chat.js', 'frontend-payroll/js/help-chat.js']) {
    expect(read(f)).toContain("/dashboard/js/help-do.js?v=");
  }
});
