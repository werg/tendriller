/**
 * A published release is public to everyone the page serves, so it may name only the page's bare
 * address, never the agent's keyed page link (`/s/<key>/`, the owner's) or its key.
 */

/**
 * The link key of a keyed page link `https://<page>/s/<key>/…`, or null for any other URL.
 * @param {unknown} pageUrl
 * @returns {string | null}
 */
export function pageLinkKey(pageUrl) {
  try { return /^\/s\/([A-Za-z0-9_-]{8,})\//u.exec(new URL(/** @type {string} */ (pageUrl)).pathname)?.[1] ?? null; } catch { return null; }
}

/**
 * Refuse publishing `entries` if any file contains the link key of `pageUrl`.
 * @param {Iterable<{ path: string, bytes: Uint8Array }>} entries
 * @param {unknown} pageUrl
 */
export function refuseLinkKey(entries, pageUrl) {
  const key = pageLinkKey(pageUrl);
  if (!key) return;
  const latin1 = new TextDecoder('latin1');
  for (const { path, bytes } of entries) {
    if (latin1.decode(bytes).includes(key)) {
      throw Object.assign(Error(`${path} contains the page's link key; a published release may name only the page's bare address.`), { code: 'public_owner_link', path });
    }
  }
}
