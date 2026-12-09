/**
 * The page base URL host requests go under. It takes the `/s/<key>/` link prefix from the
 * current location when there is one (a guest opens the page through its own link, never the
 * owner's). A visitor who opened a public page at its bare address (no link in the path) talks to
 * that address: its page session, and so the account it signed in with, belongs to it, while the
 * owner's keyed link answers that visitor as anonymous. Without a location (Node), `page_url`.
 */
export function pageApiBase(configuration, location = globalThis.location) {
  const configured = new URL(configuration.page_url);
  let here = null;
  try { here = location ? new URL(location.href) : null; } catch {}
  if (!here || !/^https?:$/u.test(here.protocol)) return configured.href;
  const link = /^\/s\/([A-Za-z0-9_-]+)\//u.exec(here.pathname);
  return link ? new URL(`/s/${link[1]}/`, configured.origin).href : new URL('/', here.origin).href;
}
