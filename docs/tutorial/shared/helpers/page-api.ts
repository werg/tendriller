/**
 * The page base URL host requests go under. In a browser it stays on the current origin (where the
 * `__Host-` page session cookie lives, whether accessed on a named subdomain, fallback ID host, or
 * verified custom domain), keeping the `/s/<key>/` link prefix from the current location when there
 * is one (a guest opens the page through its own link, never the owner's). A visitor who opened a
 * public page at its bare address talks to that address: its page session belongs to it, while the
 * owner's keyed link answers that visitor as anonymous. Without an HTTP(S) location (Node), `page_url`.
 * @param configuration The page's `configuration.json`, which states `page_url`.
 */
export function pageApiBase(
  configuration: { page_url?: string },
  location: { href: string } | null = globalThis.location,
): string {
  const configured = new URL(configuration.page_url as string);
  let here: URL | null = null;
  try { here = location ? new URL(location.href) : null; } catch {}
  if (!here || !/^https?:$/u.test(here.protocol)) return configured.href;
  const link = /^\/s\/([A-Za-z0-9_-]+)\//u.exec(here.pathname);
  return link ? new URL(`/s/${link[1]}/`, here.origin).href : new URL('/', here.origin).href;
}
