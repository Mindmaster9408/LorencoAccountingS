'use strict';

/**
 * Normalise a client-supplied idempotency key for the UUID columns
 * supplier_payments.idempotency_key and customer_payments.idempotency_key (migration 064).
 *
 * Why (2026-12-08): the screens send a UUID, but the Grok MCP bot sends its own readable keys
 * (e.g. "xero-pay-2026-11-30"). Postgres refused those ("invalid input syntax for type uuid")
 * AFTER the GL journal had been posted, so every bot payment was posted and auto-reversed and
 * never recorded.
 *
 * Rule: a valid UUID is used as-is (lower-cased); any other non-empty string is turned into a
 * stable UUID (SHA-256 of the trimmed key, formatted as a version-5-style UUID). The same key
 * always gives the same UUID, so duplicate protection still works for the bot's keys.
 * Empty / missing → null (no idempotency).
 */
const crypto = require('crypto');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toIdempotencyUuid(key) {
  if (key === undefined || key === null) return null;
  const s = String(key).trim();
  if (!s) return null;
  if (UUID_RE.test(s)) return s.toLowerCase();
  const h = crypto.createHash('sha256').update('eco-idempotency:' + s).digest('hex');
  // version 5 nibble + RFC 4122 variant bits, so the result is a well-formed UUID
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

module.exports = { toIdempotencyUuid, UUID_RE };
