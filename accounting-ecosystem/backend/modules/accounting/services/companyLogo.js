'use strict';

/**
 * Company logo — one place to read and validate it (2026-12-02).
 *
 * The logo lives in companies.logo_data as a data URI — the same column Paytime
 * already uses for payslips (frontend-payroll company-details.html, max 500 KB),
 * so a company has ONE logo across the ecosystem. Leo's invoices, quotes and
 * statements print it (invoicePdfService.drawCompanyHeader); Leo's company page
 * uploads it (routes/company.js).
 *
 * Only PNG and JPEG — the two formats pdfkit (server PDFs) and jsPDF (Paytime)
 * both draw. The bytes are checked, not just the declared type.
 */

const MAX_LOGO_BYTES = 500 * 1024;
const DATA_URI = /^data:image\/(png|jpe?g);base64,([A-Za-z0-9+/=\s]+)$/i;

function sniff(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  return null;
}

/**
 * Validate an uploaded logo data URI.
 * @returns {{ dataUri: string, buffer: Buffer, mime: string }}  throws an Error with statusCode 400 when invalid
 */
function parseLogoDataUri(value) {
  const bad = msg => Object.assign(new Error(msg), { statusCode: 400 });
  const m = DATA_URI.exec(String(value || '').trim());
  if (!m) throw bad('The logo must be a PNG or JPG image.');
  const buffer = Buffer.from(m[2].replace(/\s/g, ''), 'base64');
  if (!buffer.length) throw bad('The logo file is empty.');
  if (buffer.length > MAX_LOGO_BYTES) throw bad('The logo is too large — use an image under 500 KB.');
  const kind = sniff(buffer);
  if (!kind) throw bad('The file is not a valid PNG or JPG image.');
  const mime = kind === 'png' ? 'image/png' : 'image/jpeg';
  return { dataUri: `data:${mime};base64,${buffer.toString('base64')}`, buffer, mime };
}

/** The logo as a Buffer for pdfkit, or null (missing / unreadable logo never breaks a PDF). */
function logoBufferFromDataUri(value) {
  if (!value) return null;
  try { return parseLogoDataUri(value).buffer; } catch (_) { return null; }
}

module.exports = { parseLogoDataUri, logoBufferFromDataUri, MAX_LOGO_BYTES };
