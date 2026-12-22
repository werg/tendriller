// Putting many content items on the host together.
//
// A log application session's `content.put` stores an item on this device and then sends it to the
// host in a request of its own, and the host takes those one after another: a page's 113 source
// files took 115 requests and 25 s. `putContentBatch` stores every item the same way and sends them
// in one `publishContent`, which carries their nodes in a few content requests (2 MiB each).

/** @typedef {{ readonly bytes: Uint8Array, readonly mediaType: string }} ContentBatchItem */
/** @typedef {{ readonly visibility: 'public' } | { readonly visibility: 'private', readonly group?: string, readonly deduplicate: true }} ContentBatchOptions */
/** @typedef {Awaited<ReturnType<import('@chronolog/peer-session/log-service').LogContent['put']>>} ContentRef */
/**
 * What a batch needs of a log application session.
 * @typedef {{
 *   readonly content: {
 *     readonly store: { put(bytes: Uint8Array, options: object): Promise<ContentRef> },
 *     put(bytes: Uint8Array, options: object): Promise<unknown>,
 *   },
 *   readonly session: { publishContent(roots: readonly string[]): Promise<unknown> },
 * }} ContentBatchApplication
 */

/** Most roots one `publishContent` call names (the host takes 4096 a request). */
const PUBLISH_ROOTS = 1024;
/** @param {ContentRef} ref */
const rootOf = ref => 'id' in ref ? ref.id : ref.hash;

/**
 * How a page's source is stored, by the page's owner and by hosted MCP alike: public only on a log with
 * nothing private (`privateLog`), otherwise private and convergent, under the source domain's key group when
 * it has one. The domain's own label does not decide: `source` sits in the public `app` domain of a public
 * page with key groups.
 * @param {boolean} privateLog @param {string | null} [label]
 * @returns {ContentBatchOptions}
 */
export function sourceContentOptions(privateLog, label) {
  if (!privateLog) return { visibility: 'public' };
  return { visibility: 'private', ...(label && label !== 'public' ? { group: label } : {}), deduplicate: true };
}

/**
 * Store `items` (`[{ bytes, mediaType }]`) as `app.content.put(bytes, { ...options, mediaType })`
 * stores each (public, or private under `options.group`) and put them on the host together. What
 * the host does not take now (offline, refused) is handed to `content.put` in the background, which
 * keeps it on the device and sends it with the session's next sync. Returns the references, in order.
 * @param {ContentBatchApplication} app @param {readonly ContentBatchItem[]} items @param {ContentBatchOptions} options
 */
export async function putContentBatch(app, items, options) {
  if (!Array.isArray(items) || items.some(item => !(item?.bytes instanceof Uint8Array) || typeof item.mediaType !== 'string')) {
    throw Object.assign(new Error('Send [{ bytes, mediaType }].'), { code: 'content_batch_invalid' });
  }
  const refs = [];
  for (const { bytes, mediaType } of items) refs.push(await app.content.store.put(bytes, { ...options, mediaType }));
  const roots = [...new Set(refs.map(rootOf))];
  try {
    for (let at = 0; at < roots.length; at += PUBLISH_ROOTS) await app.session.publishContent(roots.slice(at, at + PUBLISH_ROOTS));
  } catch {
    for (const { bytes, mediaType } of items) await app.content.put(bytes, { ...options, mediaType, publish: 'background' });
  }
  return refs;
}
