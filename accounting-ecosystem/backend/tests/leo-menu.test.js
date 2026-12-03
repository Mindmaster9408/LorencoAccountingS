'use strict';

/** Leo menu (2026-12-03): every link opens a real screen — no href="#" dead links. */

const fs = require('fs');
const path = require('path');

const FE = path.join(__dirname, '..', '..', 'frontend-accounting');
const nav = fs.readFileSync(path.join(FE, 'js', 'navigation.js'), 'utf8');
const navHtml = nav.slice(nav.indexOf('<nav class="main-nav">'), nav.indexOf('</nav>'))
  .replace(/<!--[\s\S]*?-->/g, '');   // comments explain removals; only real markup counts

describe('Leo main menu', () => {
  test('no link goes nowhere', () => {
    expect(navHtml).not.toMatch(/<a href="#"/);
  });

  test('every /accounting/ link points at a page that exists', () => {
    const pages = [...navHtml.matchAll(/href="\/accounting\/([a-z0-9-]+\.html)/g)].map(m => m[1]);
    expect(pages.length).toBeGreaterThan(30);
    for (const p of new Set(pages)) expect(fs.existsSync(path.join(FE, p))).toBe(true);
  });

  test('Tax & Financial Year opens the tax section of the company page', () => {
    expect(navHtml).toContain('href="/accounting/company.html#tax-info">Tax &amp; Financial Year');
    expect(fs.readFileSync(path.join(FE, 'company.html'), 'utf8')).toMatch(/id="tax-info"/);
  });

  test('removed placeholders stay gone', () => {
    for (const t of ['Backup &amp; Restore', 'Quick View', 'Payment Processing', 'AI Review Queue', 'Data Export', 'API Keys']) {
      expect(navHtml).not.toContain(t);
    }
  });
});
