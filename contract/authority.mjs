/** @typedef {{ readonly record: string }} AuthorityRecord Canonical bytes of a public control record, as lowercase hex. */

/**
 * Public control records are canonical Chronolog bytes carried as lowercase hex.
 * @param {Uint8Array} bytes
 * @returns {AuthorityRecord}
 */
export function authorityRecord(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected canonical record bytes');
  return { record: Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('') };
}

/** @param {unknown} value @param {number} [limit] */
export function authorityRecordBytes(value, limit = 1024 * 1024) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 1 ||
      !('record' in value) || typeof value.record !== 'string' || !/^(?:[0-9a-f]{2})+$/.test(value.record) || value.record.length > limit * 2) {
    throw Object.assign(new Error('Expected a bounded canonical hex record'), { code: 'authority_record_invalid' });
  }
  return Uint8Array.from(value.record.match(/../g) ?? [], byte => parseInt(byte, 16));
}
