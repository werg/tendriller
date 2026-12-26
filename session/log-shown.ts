// Rows of this page that another page's program checks for itself, as the page's owner serves them
// (`shown.*`; Chronolog's docs/SHOWN.md). The page session offers them as `session.show`,
// `session.setSource` and `session.sources` (session/page-session.ts).

import type { LogApplicationSession } from './log-primitives.ts';

export interface PageShown {
  /** Rows of a domain here, under its signers' newest statement: they go into a write on another page as `shown`. Null while nothing signed can be shown. */
  show: LogApplicationSession['show'];
  /** Go by another page's log and name it here; administrators only. */
  setSource: LogApplicationSession['setSource'];
  /** The logs this page goes by for people's rights. */
  sources: () => Promise<ReturnType<LogApplicationSession['sources']>>;
}

export function shownExtensions(app: LogApplicationSession) {
  return {
    methods: {
      'shown.show': ((domain, rows, options) => app.show(domain, rows, options)) as PageShown['show'],
      'shown.setSource': ((name, source, options) => app.setSource(name, source, options)) as PageShown['setSource'],
      'shown.sources': async () => app.sources(),
    },
    access: { 'shown.show': 'read', 'shown.setSource': 'admin', 'shown.sources': 'read' } as const,
  };
}
