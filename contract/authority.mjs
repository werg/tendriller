/** Base64 characters of asset bytes one publication request carries (8 MiB of bytes; the host's per-request bound). */
export const PUBLICATION_PAGE_BASE64 = Math.floor(8 * 1024 * 1024 / 3) * 4;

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

/**
 * Admission and publication transport. Facts (operations, evidence, envelopes) move only over
 * sync-v3 (`PeersClient.syncEndpoint`). Callers verify every signature locally.
 */
export function createAuthorityClient(dispatch, { applicationId } = {}) {
  const request = async (path, options) => {
    options?.signal?.throwIfAborted();
    const value = await (options === undefined ? dispatch(path) : dispatch(path, options));
    options?.signal?.throwIfAborted();
    return value;
  };
  if (applicationId !== undefined && (typeof applicationId !== 'string' || !/^[a-f0-9]{64}$/.test(applicationId))) {
    throw new TypeError('Pin a stable application ID, not a remote resolver');
  }
  const metadata = async promise => {
    const value = await promise;
    if (applicationId !== undefined && value?.selection?.id !== applicationId) {
      throw Object.assign(Error('Host application scope mismatch'), { code: 'application_scope_mismatch' });
    }
    return value;
  };
  return Object.freeze({
    application: options => metadata(request(options?.bootstrap ? 'application?bootstrap=1' : 'application', options)),
    prepare: configuration => metadata(request('application', { method: 'POST', body: configuration })),
    enroll: (proof, invite) => metadata(request('peers/enrollment', { method: 'POST', body: { action: 'enroll', proof, ...(invite === undefined ? {} : { invite }) } })),
    enrollAgent: () => metadata(request('peers/enrollment', { method: 'POST', body: { action: 'enroll-agent' } })),
    initialize: ({ genesis, casNodes, publicOps, initializationProof } = {}) => metadata(request('peers/enrollment', {
      method: 'POST',
      body: {
        action: 'initialize',
        genesis,
        ...(casNodes === undefined ? {} : { casNodes }),
        ...(publicOps === undefined ? {} : { publicOps }),
        ...(initializationProof === undefined ? {} : { initializationProof }),
      },
    })),
    notarizeFrontier: (options) => request('peers/enrollment', {
      method: 'POST',
      body: {
        action: 'notary',
      },
      ...options,
    }),
    admissions: options => request('peers/enrollment', { method: 'POST', body: { action: 'admissions' }, ...options }),
    submitJoinRequest: (reqRecord, options) => request('peers/enrollment', { method: 'POST', body: { action: 'join_request', request: reqRecord }, ...options }),
    joinRequests: options => request('peers/enrollment', { method: 'POST', body: { action: 'join_requests' }, ...options }),
    publication: (id, { branch } = {}) => request('peers/publication', { method: 'POST', body: { action: 'read', ...(id === undefined ? {} : { id }), ...(branch === undefined ? {} : { branch }) } }),
    // A release whose assets exceed one request stages them in pages first (each page at most
    // PUBLICATION_PAGE_BASE64 base64 characters); the publish then names already-stored content.
    async publish(op, assets) {
      const list = Array.isArray(assets) ? assets : [];
      const size = asset => typeof asset?.bytes === 'string' ? asset.bytes.length : 0;
      if (list.reduce((sum, asset) => sum + size(asset), 0) <= PUBLICATION_PAGE_BASE64) {
        return request('peers/publication', { method: 'POST', body: { action: 'publish', op, assets: list } });
      }
      let page = [], pageSize = 0;
      const flush = async () => {
        if (page.length) await request('peers/publication', { method: 'POST', body: { action: 'stage', op, assets: page } });
        page = []; pageSize = 0;
      };
      for (const asset of list) {
        if (pageSize + size(asset) > PUBLICATION_PAGE_BASE64) await flush();
        page.push(asset); pageSize += size(asset);
      }
      await flush();
      return request('peers/publication', { method: 'POST', body: { action: 'publish', op, assets: [] } });
    },
    groups: options => request('groups', options),
    ackDeparture: (publicKey, options) => request(`groups/departures/${encodeURIComponent(publicKey)}/ack`, { method: 'POST', ...options }),
  });
}
