'use strict';

/**
 * ============================================================================
 * Auth throttling — brute-force protection (audit K2, 2026-11-27)
 * ============================================================================
 * Before this, /api/auth/login, /register, the password-reset routes and the
 * POS manager-PIN check accepted unlimited attempts. A 4–6 digit manager PIN
 * is at most a million guesses; a cashier who is already logged in could find
 * it and then approve their own voids and discounts.
 *
 * Two layers:
 *   1. Per IP (express-rate-limit) — counts FAILED requests only, so a busy
 *      office behind one IP is not slowed down by successful logins.
 *   2. Per account / per cashier (FailureLock) — N failures inside a window
 *      lock that key for a while. Works across IPs.
 *
 * State lives in process memory (one Render instance, like modules/mcp/rateLimit.js).
 * A restart clears it — acceptable for throttling; the audit trail is in the DB.
 * Needs app.set('trust proxy', …) in server.js, otherwise every request on
 * Render shows the proxy's IP and all users share one bucket.
 *
 * Env overrides: AUTH_LOGIN_MAX_FAILURES, AUTH_LOCK_MINUTES, MANAGER_PIN_MAX_FAILURES
 * ============================================================================
 */

const rateLimit = require('express-rate-limit');

const num = (v, d) => { const n = parseInt(v, 10); return n > 0 ? n : d; };
const MINUTE = 60 * 1000;

/**
 * Counts failures per key inside a sliding window; at maxFailures the key is
 * locked for lockMs. A success resets the key.
 */
class FailureLock {
  constructor({ maxFailures, windowMs, lockMs }) {
    this.maxFailures = maxFailures;
    this.windowMs = windowMs;
    this.lockMs = lockMs;
    this.map = new Map(); // key → { failures: number[], lockedUntil: number }
  }

  /** @returns {{ locked: boolean, retryAfterSec: number }} */
  status(key, now = Date.now()) {
    const e = this.map.get(key);
    if (e && e.lockedUntil > now) {
      return { locked: true, retryAfterSec: Math.ceil((e.lockedUntil - now) / 1000) };
    }
    return { locked: false, retryAfterSec: 0 };
  }

  /**
   * Record one failure.
   * @returns {{ lockedNow: boolean, failures: number, remaining: number }}
   *   lockedNow = this failure crossed the threshold (log it once).
   */
  fail(key, now = Date.now()) {
    let e = this.map.get(key);
    if (!e) { e = { failures: [], lockedUntil: 0 }; this.map.set(key, e); }
    e.failures = e.failures.filter(t => now - t < this.windowMs);
    e.failures.push(now);
    if (e.failures.length >= this.maxFailures) {
      e.lockedUntil = now + this.lockMs;
      const failures = e.failures.length;
      e.failures = [];
      return { lockedNow: true, failures, remaining: 0 };
    }
    return { lockedNow: false, failures: e.failures.length, remaining: this.maxFailures - e.failures.length };
  }

  reset(key) { this.map.delete(key); }

  prune(now = Date.now()) {
    for (const [k, e] of this.map) {
      if (e.lockedUntil <= now && e.failures.every(t => now - t >= this.windowMs)) this.map.delete(k);
    }
  }
}

const LOCK_MS = num(process.env.AUTH_LOCK_MINUTES, 15) * MINUTE;

/** Account lock for password logins: 10 failures / 15 min → 15 min. Key = normalized login. */
const loginLock = new FailureLock({
  maxFailures: num(process.env.AUTH_LOGIN_MAX_FAILURES, 10), windowMs: 15 * MINUTE, lockMs: LOCK_MS,
});

/** Manager-PIN lock per cashier per company: 5 wrong PINs / 15 min → 15 min. */
const managerPinLock = new FailureLock({
  maxFailures: num(process.env.MANAGER_PIN_MAX_FAILURES, 5), windowMs: 15 * MINUTE, lockMs: LOCK_MS,
});

const _pruneTimer = setInterval(() => { loginLock.prune(); managerPinLock.prune(); }, 5 * MINUTE);
if (_pruneTimer.unref) _pruneTimer.unref();

function lockMessage(retryAfterSec) {
  const minutes = Math.max(1, Math.ceil(retryAfterSec / 60));
  return `Too many failed attempts. Please try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;
}

// ── Per-IP limiters ──────────────────────────────────────────────────────────
// Skipped under jest (NODE_ENV=test): suites log in many times from one address.
// FailureLock is unit-tested directly in tests/auth-throttle.test.js.
const skipInTests = () => process.env.NODE_ENV === 'test';
const limiter = (max, windowMs, error, skipSuccessfulRequests = true) => rateLimit({
  windowMs, max, skipSuccessfulRequests, standardHeaders: true, legacyHeaders: false,
  skip: skipInTests, message: { error, code: 'RATE_LIMITED' },
});

/** /login and /2fa/login-verify: 20 failed attempts per IP per 15 min. */
const loginIpLimiter = limiter(20, 15 * MINUTE, 'Too many failed login attempts from this network. Please try again in 15 minutes.');
/** /register: 10 per IP per hour (successful ones count too — each creates a company). */
const registerIpLimiter = limiter(10, 60 * MINUTE, 'Too many registrations from this network. Please try again later.', false);
/** Password reset request + reset: 10 per IP per 15 min. */
const passwordResetIpLimiter = limiter(10, 15 * MINUTE, 'Too many password reset attempts. Please try again in 15 minutes.', false);

module.exports = {
  FailureLock,
  loginLock,
  managerPinLock,
  lockMessage,
  loginIpLimiter,
  registerIpLimiter,
  passwordResetIpLimiter,
};
