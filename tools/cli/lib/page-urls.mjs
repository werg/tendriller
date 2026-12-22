// Shared helpers for distinguishing public (`bare_url`), owner first-open (`open_url`),
// and keyed capability (`page_url`) page URLs across CLI commands.
export const PUBLIC_ACCESS_MODES = Object.freeze(['read', 'write', 'write-anonymous']);

/** @param {unknown} access @returns {access is string} */
export function isPublicAccess(access) {
  return typeof access === 'string' && PUBLIC_ACCESS_MODES.includes(access);
}

/**
 * Clean origin URL (`https://<host>/`) without any `/s/<key>/` capability segment.
 * Prefers an explicit `bare_url` returned by the host, falling back to the origin of `page_url`.
 */
/** @param {{ bare_url?: unknown, page_url?: unknown } | null | undefined} page */
export function bareUrlForPage(page) {
  if (typeof page?.bare_url === 'string' && page.bare_url.trim()) return page.bare_url.trim();
  const raw = typeof page?.page_url === 'string' ? page.page_url.trim() : '';
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return `${parsed.origin}/`;
  } catch {
    return null;
  }
}

/**
 * Clear URL sharing guidance for public pages (`read`, `write`, `write-anonymous`),
 * distinguishing `bare_url`, `open_url`, and keyed `page_url`.
 * @param {{ access?: unknown, bareUrl?: string | null, hasOpenUrl?: boolean }} [options]
 */
export function publicUrlGuidance({ access, bareUrl, hasOpenUrl = true } = {}) {
  const mode = isPublicAccess(access) ? access : 'public';
  const visitor = bareUrl ? `bare_url (${bareUrl})` : 'bare_url';
  const owner = hasOpenUrl ? 'open_url' : 'open_url (or page_url if open_url is absent)';
  return `Share ${visitor} with visitors — it is the clean public URL (no /s/<key>/ capability path). Use ${owner} only as the owner-only first-open link to sign in and admit your browser as owner/admin. Never share keyed page_url publicly on a public (${mode}) page (page_url is only needed for private pages).`;
}
