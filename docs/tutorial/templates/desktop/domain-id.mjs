// Zero-dependency Desktop domain resolver kept separate from domain.mjs so page.mjs
// never drags reducer definitions or @chronolog/peer-session/browser into first paint.
export function resolveDesktopDomain(sessionOrGenesis = null) {
  const domains = sessionOrGenesis?.genesis?.domains ?? sessionOrGenesis?.domains;
  if (Array.isArray(domains)) {
    const found = domains.find(d => Array.isArray(d?.topics) && (d.topics.includes('wm') || d.topics.includes('vfs') || d.topics.includes('os/desktop')));
    if (found?.domain) return found.domain;
    const osDomain = domains.find(d => d?.domain === 'os');
    if (osDomain) return 'os';
    const def = domains.find(d => d?.isDefaultDomain);
    if (def?.domain) return def.domain;
  }
  const byTopic = sessionOrGenesis?.domainOfTopic?.('wm') ?? sessionOrGenesis?.domainOfTopic?.('vfs');
  if (typeof byTopic === 'string' && byTopic) return byTopic;
  return 'app';
}
