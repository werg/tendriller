/** Publication authority is an independently verified source statement, never HTTP metadata. */
const receipts = new WeakMap();
const fail = (code, message = code) => Object.assign(new Error(message), { code });
const stable = value => JSON.stringify(value, (_key, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
const freeze = value => { if (value && typeof value === 'object') { for (const v of Object.values(value)) freeze(v); Object.freeze(value); } return value; };

/** A local verifier receipt binds every returned field; it is not a transferable trust flag. */
export function bindUpstreamDescriptor(remote, binding) {
  const descriptor = freeze(remote);
  receipts.set(descriptor, { ...binding, fingerprint: stable(descriptor) });
  return descriptor;
}

/**
 * Check that `descriptor` is the one this device verified for `upstream` before publication. Only a
 * pinned home-bundle manifest is verified: another Tendril page's release would be read from its
 * page log, which is not available anonymously yet.
 */
export async function assertUpstreamApplicable(_session, upstream, descriptor) {
  const receipt = receipts.get(descriptor);
  if (!receipt || receipt.fingerprint !== stable(descriptor) || receipt.source !== upstream.logId || receipt.url !== upstream.url) throw fail('UPSTREAM_VERIFICATION_REQUIRED');
  if (descriptor.kind !== 'home-bundle') throw fail('UPSTREAM_TENDRIL_UNPORTED', 'Following another Tendril page as an upstream is not available on the page log yet.');
}
