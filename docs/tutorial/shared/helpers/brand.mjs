// The host's names for itself and for a page, in text the kit writes: a host with its own brand
// passes them with the page (`__TENDRIL__.brand`), and everything else is Tendriller's.

const names = () => /** @type {any} */ (globalThis).__TENDRIL__?.brand ?? null;

/** The host's name. */
export const brandName = () => names()?.name ?? 'Tendriller';

/**
 * Kit-written text in the host's names. Never for text a person wrote.
 * @param {string} text
 */
export function branded(text) {
  const own = names();
  return own ? text.replace(/\bTendriller\b(?!-)/g, own.name).replace(/\bTendril(s?)\b/g, `${own.page}$1`) : text;
}
