/**
 * The page base URL host requests go under. In a browser it stays on the current origin (where the
 * `__Host-` page session cookie lives, whether accessed on a named subdomain, fallback ID host, or
 * verified custom domain), keeping the `/s/<key>/` link prefix from the current location when there
 * is one (a guest opens the page through its own link, never the owner's). A visitor who opened a
 * public page at its bare address talks to that address: its page session belongs to it, while the
 * owner's keyed link answers that visitor as anonymous. Without an HTTP(S) location (Node), `page_url`.
 * @param {{ page_url?: string }} configuration The page's `configuration.json`, which states `page_url`.
 * @param {{ href: string } | null} [location]
 * @returns {string}
 */
export function pageApiBase(configuration, location = globalThis.location) {
  const configured = new URL(/** @type {string} */ (configuration.page_url));
  /** @type {URL | null} */
  let here = null;
  try { here = location ? new URL(location.href) : null; } catch {}
  if (!here || !/^https?:$/u.test(here.protocol)) return configured.href;
  const link = /^\/s\/([A-Za-z0-9_-]+)\//u.exec(here.pathname);
  return link ? new URL(`/s/${link[1]}/`, here.origin).href : new URL('/', here.origin).href;
}
