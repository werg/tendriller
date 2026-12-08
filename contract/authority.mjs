/** Public control records are canonical Chronolog v2 bytes carried as lowercase hex. */
export function authorityRecord(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected canonical record bytes');
  return { record: Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('') };
}

export function authorityRecordBytes(value, limit = 1024 * 1024) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 1 ||
      typeof value.record !== 'string' || !/^(?:[0-9a-f]{2})+$/.test(value.record) || value.record.length > limit * 2) {
    throw Object.assign(new Error('Expected a bounded canonical hex record'), { code: 'authority_record_invalid' });
  }
  return Uint8Array.from(value.record.match(/../g), byte => parseInt(byte, 16));
}
