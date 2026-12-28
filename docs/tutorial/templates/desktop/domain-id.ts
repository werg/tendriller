// Zero-dependency Desktop domain resolver kept separate from domain.mjs so page.mjs
// never drags reducer definitions or @chronolog/peer-session/browser into first paint.
export interface DomainEntry {
  domain?: string;
  topics?: readonly string[];
  isDefaultDomain?: boolean;
}

export interface DomainSource {
  domainOf?(topic: string): unknown;
  session?: { domainOf?(topic: string): unknown };
}

export function resolveDesktopDomain(sessionOrGenesis: DomainSource | object | null = null): string {
  const source = sessionOrGenesis as DomainSource | null;
  const byTopic = source?.domainOf?.('wm') ?? source?.domainOf?.('vfs') ?? source?.session?.domainOf?.('wm') ?? source?.session?.domainOf?.('vfs');
  if (typeof byTopic === 'string' && byTopic) return byTopic;
  return '/';
}
