'use strict';

// frontend-accounting/js/eco-api-interceptor.js rewrites /api/* → /api/accounting/*
// except for shared ecosystem routes. 2026-12-04: /api/client-links was missing
// from the exception list, so every Leo "Link" / approve / reject click went to
// /api/accounting/client-links/... and 404'd "Endpoint not found".

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend-accounting', 'js', 'eco-api-interceptor.js'), 'utf8');

function loadInterceptor() {
  const seen = [];
  const store = {};
  const window = { fetch: (url) => { seen.push(url); return Promise.resolve({}); }, location: { assign: () => {}, href: '', pathname: '/accounting/x.html' } };
  function XMLHttpRequest() {}
  XMLHttpRequest.prototype.open = function (_m, url) { seen.push(url); };
  const ctx = {
    window, XMLHttpRequest, console,
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
  };
  ctx.window.localStorage = ctx.localStorage;
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  return { fetch: (u) => { ctx.window.fetch(u); return seen[seen.length - 1]; } };
}

const api = loadInterceptor();

test.each([
  '/api/client-links/lookup',
  '/api/client-links/customers/29/link',
  '/api/client-links/pending',
  '/api/client-links/suppliers/5/approve',
  '/api/client-links/suppliers/5/reject',
  '/api/users/me',
  '/api/eco-clients',
  '/api/help/ask',
])('shared route %s is NOT rewritten', (u) => {
  expect(api.fetch(u)).toBe(u);
});

test.each([
  ['/api/journals', '/api/accounting/journals'],
  ['/api/accounts', '/api/accounting/accounts'],
  ['/api/accounting/customer-invoices', '/api/accounting/customer-invoices'],
])('accounting route %s → %s', (u, expected) => {
  expect(api.fetch(u)).toBe(expected);
});
