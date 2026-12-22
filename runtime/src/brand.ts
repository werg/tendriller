/** Runtime-written text in the host's own names (`__TENDRIL__.brand`); Tendriller's without one. */
export function branded(text: string): string {
  const own = window.__TENDRIL__?.brand;
  return own ? text.replace(/\bTendriller\b(?!-)/g, own.name).replace(/\bTendril(s?)\b/g, `${own.page}$1`) : text;
}
