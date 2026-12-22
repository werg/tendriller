// Zero-dependency Desktop domain resolver kept separate from domain.mjs so page.mjs
// never drags reducer definitions or @chronolog/peer-session/browser into first paint.
/** @typedef {{ domain?: string, topics?: readonly string[], isDefaultDomain?: boolean }} DomainEntry */
/** @typedef {{ genesis?: { domains?: DomainEntry[] }, domains?: DomainEntry[], domainOfTopic?(topic: string): unknown }} DomainSource */
/**
 * @param {object | null} [sessionOrGenesis] a `DomainSource`: a session, a genesis or neither
 * @returns {string}
 */
export function resolveDesktopDomain(sessionOrGenesis = null) {
  const source = /** @type {DomainSource | null} */ (sessionOrGenesis);
  const domains = source?.genesis?.domains ?? source?.domains;
  if (Array.isArray(domains)) {
    const found = domains.find(d => Array.isArray(d?.topics) && (d.topics.includes('wm') || d.topics.includes('vfs') || d.topics.includes('os/desktop')));
    if (found?.domain) return found.domain;
    const osDomain = domains.find(d => d?.domain === 'os');
    if (osDomain) return 'os';
    const def = domains.find(d => d?.isDefaultDomain);
    if (def?.domain) return def.domain;
  }
  const byTopic = source?.domainOfTopic?.('wm') ?? source?.domainOfTopic?.('vfs');
  if (typeof byTopic === 'string' && byTopic) return byTopic;
  return 'app';
}
