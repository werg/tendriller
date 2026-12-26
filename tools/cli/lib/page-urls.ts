// Shared helpers for distinguishing public (`bare_url`), owner first-open (`open_url`),
// and keyed capability (`page_url`) page URLs across CLI commands.
export const PUBLIC_ACCESS_MODES = Object.freeze(['read', 'write', 'write-anonymous'] as const);

export function isPublicAccess(access: unknown): access is string {
  return typeof access === 'string' && (PUBLIC_ACCESS_MODES as readonly string[]).includes(access);
}

/**
 * Clean origin URL (`https://<host>/`) without any `/s/<key>/` capability segment.
 * Prefers an explicit `bare_url` returned by the host, falling back to the origin of `page_url`.
 */
export function bareUrlForPage(page: { bare_url?: unknown; page_url?: unknown } | null | undefined): string | null {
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
 */
export function publicUrlGuidance(
  { access, bareUrl, hasOpenUrl = true }: { access?: unknown; bareUrl?: string | null; hasOpenUrl?: boolean } = {},
): string {
  const mode = isPublicAccess(access) ? access : 'public';
  const visitor = bareUrl ? `bare_url (${bareUrl})` : 'bare_url';
  const owner = hasOpenUrl ? 'open_url' : 'open_url (or page_url if open_url is absent)';
  return `Share ${visitor} with visitors — it is the clean public URL (no /s/<key>/ capability path). Use ${owner} only as the owner-only first-open link to sign in and admit your browser as owner/admin. Never share keyed page_url publicly on a public (${mode}) page (page_url is only needed for private pages).`;
}
