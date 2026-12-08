'use strict';
// services/idempotencyKey.js — 2026-12-08: bot keys like "xero-pay-…" broke supplier payments
// (UUID column) after the GL post. Any key must now become a stable, valid UUID.
const { toIdempotencyUuid, UUID_RE } = require('../modules/accounting/services/idempotencyKey');

test('a real UUID is kept (lower-cased)', () => {
  expect(toIdempotencyUuid('3F2504E0-4F89-11D3-9A0C-0305E82C3301')).toBe('3f2504e0-4f89-11d3-9a0c-0305e82c3301');
});

test('any other key becomes a valid UUID', () => {
  for (const k of ['xero-pay-2026-11-30', 'mcp-c-1', '12345', 'a b c', 'ö-ü']) {
    expect(toIdempotencyUuid(k)).toMatch(UUID_RE);
  }
});

test('same key → same UUID; different key → different UUID (duplicate protection still works)', () => {
  expect(toIdempotencyUuid('xero-pay-2026-11-30')).toBe(toIdempotencyUuid('  xero-pay-2026-11-30 '));
  expect(toIdempotencyUuid('xero-pay-2026-11-30')).not.toBe(toIdempotencyUuid('xero-pay-2026-12-01'));
});

test('empty / missing → null (no idempotency)', () => {
  for (const k of [undefined, null, '', '   ']) expect(toIdempotencyUuid(k)).toBeNull();
});
