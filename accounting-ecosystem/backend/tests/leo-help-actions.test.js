'use strict';

// 2026-12-07 (Ruan): Lenny's "Create … now" buttons. Each action in
// frontend-accounting/js/navigation.js links to <page>?do=<key>; the shared
// ?do= handler clicks the page's button marked data-help-do="<key>".
// Guard: every action points at a real help article, a real page, and a
// button on that page with the matching marker — so a renamed/removed button
// or article is caught here instead of a dead button in the bot.

const fs = require('fs');
const path = require('path');

const FE = path.join(__dirname, '..', '..', 'frontend-accounting');
const NAV = fs.readFileSync(path.join(FE, 'js', 'navigation.js'), 'utf8');
const { articles } = require('../../docs/sevco/help/leo-articles.json');
const WIDGET = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend-ecosystem', 'js', 'app-help-chat.js'), 'utf8');

const actions = [...NAV.matchAll(/'([a-z-]+\/[a-z-]+)':\s*\{\s*url:\s*'([^']+)',\s*AF:\s*"([^"]+)",\s*EN:\s*'([^']+)'/g)]
  .map(m => ({ slug: m[1], url: m[2], af: m[3], en: m[4] }));

test('the expected create actions are configured', () => {
  expect(actions.length).toBe(14);
});

test.each(actions.map(a => [a.slug, a]))('%s → real article, page and marked button', (_slug, a) => {
  expect(articles.some(x => x.slug === a.slug)).toBe(true);
  const u = new URL(a.url, 'https://x');
  expect(u.pathname.startsWith('/accounting/')).toBe(true);
  const key = u.searchParams.get('do');
  expect(key).toMatch(/^[a-z-]{1,40}$/);
  const page = fs.readFileSync(path.join(FE, u.pathname.replace('/accounting/', '')), 'utf8');
  const marks = page.split(`data-help-do="${key}"`).length - 1;
  expect(marks).toBe(1);
  expect(a.af.length).toBeGreaterThan(3);
  expect(a.en.length).toBeGreaterThan(3);
});

test('no page uses a marker twice or a marker without an action', () => {
  const keys = new Set(actions.map(a => new URL(a.url, 'https://x').searchParams.get('do')));
  for (const f of fs.readdirSync(FE).filter(n => n.endsWith('.html'))) {
    const found = [...fs.readFileSync(path.join(FE, f), 'utf8').matchAll(/data-help-do="([^"]+)"/g)].map(m => m[1]);
    expect(new Set(found).size).toBe(found.length);
    found.forEach(k => expect(keys.has(k)).toBe(true));
  }
});

test('widget renders actions only through safeUrl (same-site links)', () => {
  expect(WIDGET).toMatch(/var actUrl = act \? safeUrl\(act\.url\) : ''/);
  expect(WIDGET).toMatch(/esc\(actLabel\)/);
});

test('?do= handler strips the flag and never clicks a hidden button', () => {
  expect(NAV).toMatch(/qs\.delete\('do'\)/);
  expect(NAV).toMatch(/btn\.offsetParent !== null/);
});
