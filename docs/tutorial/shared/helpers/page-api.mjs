/**
 * The page base URL host requests go under. It keeps the configured origin and takes the
 * `/s/<key>/` link prefix from the current location when there is one (a guest opens the page
 * through its own link, never the owner's), otherwise `page_url`.
 */
export function pageApiBase(configuration, location = globalThis.location) {
  const configured = new URL(configuration.page_url);
  let path = null;
  try { path = location ? new URL(location.href).pathname : null; } catch {}
  const link = path ? /^\/s\/([A-Za-z0-9_-]+)\//u.exec(path) : null;
  return link ? new URL(`/s/${link[1]}/`, configured.origin).href : configured.href;
}
