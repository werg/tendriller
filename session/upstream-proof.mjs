/** Publication authority is an independently verified source statement, never HTTP metadata. */
/** @typedef {import('./upstream.mjs').UpstreamDescriptor} UpstreamDescriptor */
/** @typedef {import('./upstream.mjs').UpstreamSpec} UpstreamSpec */
/** @typedef {{ readonly source: string | null, readonly url: string }} UpstreamBinding What the descriptor was verified against. */

/** @type {WeakMap<UpstreamDescriptor, UpstreamBinding & { fingerprint: string, upstream: string }>} */
const receipts = new WeakMap();
const fail = (/** @type {string} */ code, message = code) => Object.assign(new Error(message), { code });
/** @param {unknown} value */
const stable = value => JSON.stringify(value, (_key, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
/** @template T @param {T} value @returns {T} */
const freeze = value => { if (value && typeof value === 'object') { for (const v of Object.values(value)) freeze(v); Object.freeze(value); } return value; };

/**
 * A local verifier receipt binds every returned field; it is not a transferable trust flag.
 * @param {UpstreamDescriptor} remote
 * @param {UpstreamBinding} binding
 * @param {UpstreamSpec} upstream
 */
export function bindUpstreamDescriptor(remote, binding, upstream) {
  const descriptor = freeze(remote);
  receipts.set(descriptor, { ...binding, fingerprint: stable(descriptor), upstream: stable(upstream) });
  return descriptor;
}

/**
 * Check that `descriptor` is the one this device verified for `upstream` before publication: a
 * pinned home-bundle manifest, or a Tendril page's release read from its verified page log.
 * @param {unknown} _session
 * @param {UpstreamSpec} upstream
 * @param {UpstreamDescriptor} descriptor
 */
export async function assertUpstreamApplicable(_session, upstream, descriptor) {
  const receipt = receipts.get(descriptor);
  if (!receipt || receipt.fingerprint !== stable(descriptor) || receipt.source !== upstream.logId || receipt.url !== upstream.url || receipt.upstream !== stable(upstream)) throw fail('UPSTREAM_VERIFICATION_REQUIRED');
  if (descriptor.kind !== 'home-bundle' && descriptor.kind !== 'tendril') throw fail('UPSTREAM_KIND_UNKNOWN', `Unknown upstream kind ${descriptor.kind}.`);
}
