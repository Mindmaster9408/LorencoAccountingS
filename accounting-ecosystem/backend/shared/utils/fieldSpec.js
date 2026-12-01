/**
 * Shared field-spec validation (pure). A spec maps field → rule:
 *   { type: 'text'|'date'|'enum'|'int'|'number'|'bool', required, max, min, values }
 * cleanRecord(spec, body, { partial }) → { value, errors }:
 *   - only whitelisted fields survive (company_id etc. can never be smuggled in)
 *   - '' / null clear a field; a required field may never be cleared
 *   - on create (partial = false) required fields must be present
 * Used by HR and Assets.
 */
const { isIsoDate } = require('./expiry');

function cleanValue(raw, rule) {
  if (raw === undefined) return { skip: true };
  if (raw === null || (typeof raw === 'string' && raw.trim() === '')) return { value: null };
  switch (rule.type) {
    case 'text': {
      const s = String(raw).trim();
      if (s.length > rule.max) return { error: `may be at most ${rule.max} characters` };
      return { value: s };
    }
    case 'date':
      if (!isIsoDate(String(raw))) return { error: 'must be a date (YYYY-MM-DD)' };
      return { value: String(raw) };
    case 'enum':
      if (!rule.values.includes(raw)) return { error: `must be one of: ${rule.values.join(', ')}` };
      return { value: raw };
    case 'bool':
      if (raw === true || raw === 'true' || raw === 1 || raw === '1') return { value: true };
      if (raw === false || raw === 'false' || raw === 0 || raw === '0') return { value: false };
      return { error: 'must be true or false' };
    case 'int':
    case 'number': {
      const n = Number(raw);
      if (!Number.isFinite(n) || (rule.type === 'int' && !Number.isInteger(n))) {
        return { error: rule.type === 'int' ? 'must be a whole number' : 'must be a number' };
      }
      if (rule.min !== undefined && n < rule.min) return { error: `must be at least ${rule.min}` };
      if (rule.max !== undefined && n > rule.max) return { error: `must be at most ${rule.max}` };
      return { value: n };
    }
    default:
      return { error: 'unknown field type' };
  }
}

function cleanRecord(spec, body, { partial = false } = {}) {
  const value = {};
  const errors = [];
  const src = body && typeof body === 'object' ? body : {};
  for (const [field, rule] of Object.entries(spec)) {
    const r = cleanValue(src[field], rule);
    if (r.error) { errors.push(`${field} ${r.error}`); continue; }
    if (r.skip) {
      if (rule.required && !partial) errors.push(`${field} is required`);
      continue;
    }
    if (rule.required && r.value === null) { errors.push(`${field} is required`); continue; }
    value[field] = r.value;
  }
  return { value, errors };
}

module.exports = { cleanValue, cleanRecord };
