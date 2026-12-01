/**
 * ============================================================================
 * Private file store — one PRIVATE Supabase Storage bucket per app
 * ============================================================================
 * For business / personal documents (HR employee files, asset papers).
 * Files are only ever viewed through a short-lived signed URL minted per
 * request — never a public URL, never stored. The bucket is created PRIVATE on
 * first upload if missing, and a bucket that turns out to be public is refused.
 *
 * Paths: <companyId>/<ownerId>/<uuid><ext> — always company-scoped.
 * DB / storage clients are required lazily so pure helpers unit-test without
 * credentials.
 * ============================================================================
 */
const crypto = require('crypto');

const db = () => require('../../config/database').supabase;
const storage = () => require('./storage');

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function buildStoragePath({ companyId, ownerId, originalFilename }) {
  const ext = (originalFilename && originalFilename.includes('.'))
    ? originalFilename.slice(originalFilename.lastIndexOf('.')).toLowerCase().replace(/[^.a-z0-9]/g, '')
    : '';
  return `${companyId}/${ownerId}/${crypto.randomUUID()}${ext}`;
}

function createPrivateFileStore(bucketName) {
  let bucketChecked = false;

  async function ensureBucket() {
    if (bucketChecked) return;
    const { data, error } = await db().storage.getBucket(bucketName);
    if (data && !error) {
      if (data.public) throw new Error(`Storage bucket ${bucketName} is PUBLIC — refusing to store documents in it`);
      bucketChecked = true;
      return;
    }
    const { error: createErr } = await db().storage.createBucket(bucketName, { public: false });
    if (createErr && !/already exists/i.test(createErr.message || '')) {
      throw new Error(`Could not create storage bucket ${bucketName}: ${createErr.message}`);
    }
    bucketChecked = true;
  }

  async function upload({ companyId, ownerId, buffer, originalFilename, contentType }) {
    await ensureBucket();
    const storagePath = buildStoragePath({ companyId, ownerId, originalFilename });
    const result = await storage().uploadFile(bucketName, storagePath, buffer, contentType);
    if (!result.success) throw new Error(result.error || 'Storage upload failed');
    return { storageBucket: bucketName, storagePath };
  }

  async function signedUrl(storagePath, expiresInSeconds = 300) {
    const result = await storage().getSignedUrl(bucketName, storagePath, expiresInSeconds);
    if (!result.success) throw new Error(result.error || 'Failed to generate signed URL');
    return result.url;
  }

  /** The stored file's bytes, for routes that stream a file through the API (auth + company check first). */
  async function download(storagePath) {
    const { data, error } = await db().storage.from(bucketName).download(storagePath);
    if (error || !data) throw new Error((error && error.message) || 'Storage download failed');
    return Buffer.from(await data.arrayBuffer());
  }

  /** Remove a stored file. Best effort for clean-up paths: the caller decides whether a failure matters. */
  async function remove(storagePath) {
    const { error } = await db().storage.from(bucketName).remove([storagePath]);
    if (error) throw new Error(error.message || 'Storage remove failed');
  }

  return { bucketName, upload, signedUrl, download, remove };
}

module.exports = { createPrivateFileStore, sha256Hex, buildStoragePath };
