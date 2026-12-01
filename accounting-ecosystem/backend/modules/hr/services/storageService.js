/**
 * HR — Storage Service
 * Employee documents (ID copies, contracts, permits, certificates) are personal
 * information under POPIA: PRIVATE bucket `hr-files`, signed URLs only.
 * The mechanics live in shared/services/privateFileStore.js (also used by Assets).
 */
const { createPrivateFileStore, sha256Hex, buildStoragePath } = require('../../../shared/services/privateFileStore');

const BUCKET_NAME = 'hr-files';
const store = createPrivateFileStore(BUCKET_NAME);

function uploadHrFile({ companyId, employeeId, buffer, originalFilename, contentType }) {
  return store.upload({ companyId, ownerId: employeeId, buffer, originalFilename, contentType });
}

function getSignedDownloadUrl(storagePath, expiresInSeconds = 300) {
  return store.signedUrl(storagePath, expiresInSeconds);
}

module.exports = {
  BUCKET_NAME, sha256Hex, uploadHrFile, getSignedDownloadUrl,
  _internal: { buildStoragePath: ({ companyId, employeeId, originalFilename }) => buildStoragePath({ companyId, ownerId: employeeId, originalFilename }) },
};
