'use strict';
// Firmflow "Client Portal" — rate limits for the PUBLIC (no login) routes only.
const rateLimit = require('express-rate-limit');

const portalViewLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many requests. Please try again later.' },
});
const portalUploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many upload attempts. Please try again later.' },
});

module.exports = { portalViewLimiter, portalUploadLimiter };
