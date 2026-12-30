// What a release may say of its page's address, whoever publishes it: the CLI, or the host for a hosted connection.
/** A keyed page link's `/s/<key>/` segment: the link is the owner's or a guest's, never public. */
const KEYED_PAGE_LINK = /\/s\/[A-Za-z0-9_-]{8,}(?:\/|$)/u;

/**
 * Refuse a public artifact that names a keyed page link (`/s/<key>/`) or the page's own link key:
 * the published release is readable by anyone the page serves, so only the page's bare address
 * may appear. `secrets` are further strings (the page key) that may never appear anywhere.
 */
export function assertNoOwnerLinks<T>(
  value: T,
  { secrets = [], where = 'configuration.json' }: { secrets?: unknown[]; where?: string } = {},
): T {
  const keys = secrets.filter((secret): secret is string => typeof secret === 'string' && secret.length >= 8);
  const visit = (item: unknown, path: string): void => {
    if (typeof item === 'string') {
      if (KEYED_PAGE_LINK.test(item) || keys.some(key => item.includes(key))) {
        throw Object.assign(new Error(`${where} ${path || 'value'} names a keyed page link; a public artifact may name only the page's bare address.`), { code: 'public_owner_link' });
      }
    } else if (Array.isArray(item)) item.forEach((entry, index) => visit(entry, `${path}[${index}]`));
    else if (item && typeof item === 'object') {
      for (const [name, entry] of Object.entries(item)) {
        visit(name, path);
        visit(entry, path ? `${path}.${name}` : name);
      }
    }
  };
  visit(value, '');
  return value;
}

/** Refuse a release of which any file holds the page's link key, as the starter kit does (`refuseLinkKey`). */
export function assertNoLinkKey(entries: Iterable<{ readonly path: string; readonly bytes: Uint8Array }>, linkKey: string): void {
  if (linkKey.length < 8) return;
  const latin1 = new TextDecoder('latin1');
  for (const { path, bytes } of entries) {
    if (latin1.decode(bytes).includes(linkKey)) throw Object.assign(new Error(`${path} contains the page's link key; a published release may name only the page's bare address.`), { code: 'public_owner_link' });
  }
}
